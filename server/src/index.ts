/**
 * Moodboard Sync Worker.
 *
 * API REST mínima para sincronizar la biblioteca de Moodboard entre los equipos
 * de un mismo usuario. Protegida por un token compartido (secreto SYNC_TOKEN).
 *
 * Cuenta (una sola, uso personal):
 *   POST   /login             <- { email, password } -> { token }    (público: valida y da el token)
 *   POST   /auth/setup        <- { email, password } -> { ok }       (requiere token: fija/cambia la cuenta)
 *
 *   GET    /library            -> { revision, json }  | 404 si aún no hay nada
 *   GET    /revision           -> { revision }  (sondeo barato: 0 si aún no hay nada)
 *   GET    /live               -> WebSocket: el servidor avisa { type: "revision", revision }
 *                                 cada vez que alguien guarda la biblioteca (tiempo real).
 *   PUT    /library            <- { baseRevision, json }
 *                                 200 { revision } si baseRevision coincide (o primer push)
 *                                 409 { revision, json } si hay una versión más nueva
 *                                 El documento vive en R2 (`_library/rev-N.json`), no en D1: D1
 *                                 limita una fila a 2 MB y las notas con imágenes lo superan.
 *   HEAD   /media/:name        -> 200 | 404
 *   GET    /media/:name        -> bytes de la imagen | 404
 *   PUT    /media/:name        <- bytes de la imagen (idempotente)
 *   DELETE /media/:name        -> borra la imagen de R2 (idempotente)
 *   GET    /media              -> { keys: [name, ...] }
 *   GET    /usage              -> { count, bytes }  (almacenamiento usado en R2)
 *
 * Compartir (autenticado):
 *   POST   /share              <- { boardId }  -> { token }   (idempotente por tablero)
 *   GET    /share/:boardId     -> { token } | 404
 *   DELETE /share/:boardId     -> borra el enlace (idempotente)
 *
 * Bandeja de entrada (autenticado): captura externa (extensión de Chrome en Instagram, etc.).
 *   GET    /inbox              -> { items: [{ id, media, sourceUrl, kind, w, h, createdAt }] }
 *   POST   /inbox              <- { media, sourceUrl?, kind?, w?, h? } -> { id }
 *   DELETE /inbox/:id          -> borra la fila (idempotente). Con ?media=delete borra también
 *                                 el objeto de R2 (descartar sin importar).
 *
 * Visor público (SIN token, cualquiera con el link):
 *   GET    /s/:token           -> página HTML del visor
 *   GET    /s/:token/data      -> { name, items } del tablero, en vivo desde `library`
 *   GET    /s/:token/media/:n  -> bytes de una imagen referenciada por el tablero
 */

import { DurableObject } from "cloudflare:workers";

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  SYNC_TOKEN: string;
  LIVE: DurableObjectNamespace<LiveHub>;
}

const LIBRARY_ID = "default";

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const text = (body: string, status: number): Response =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/** Comparación en tiempo constante para no filtrar el token por timing. */
function tokenMatches(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function authorized(request: Request, env: Env): boolean {
  if (!env.SYNC_TOKEN) return false;
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  return tokenMatches(header.slice(prefix.length), env.SYNC_TOKEN);
}

// ---------------------------------------------------------------------------
// Autenticación (una sola cuenta): email + contraseña -> token de sync.
// La contraseña se guarda derivada con PBKDF2-SHA256; nunca en claro.
// ---------------------------------------------------------------------------

const PBKDF2_ITERATIONS = 100_000;

function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

async function derivePassword(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
  return bufToBase64(bits);
}

/** Comparación en tiempo constante (no filtra por timing si cuántos chars coinciden). */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Fija (o cambia) el email y la contraseña de la cuenta. Protegido por el token de sync. */
async function setupAuth(request: Request, env: Env): Promise<Response> {
  const { email, password } = (await request.json()) as { email?: string; password?: string };
  if (!email || !password) return text("Faltan email o password", 400);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePassword(password, salt, PBKDF2_ITERATIONS);
  await env.DB.prepare(
    "INSERT INTO auth (id, email, pw_hash, pw_salt, iterations) VALUES (1, ?1, ?2, ?3, ?4) " +
    "ON CONFLICT(id) DO UPDATE SET email = ?1, pw_hash = ?2, pw_salt = ?3, iterations = ?4")
    .bind(email.trim().toLowerCase(), hash, bufToBase64(salt.buffer), PBKDF2_ITERATIONS)
    .run();
  return json({ ok: true });
}

/** Valida email+contraseña y, si cuadran, devuelve el token de sync para que la app lo guarde. */
async function login(request: Request, env: Env): Promise<Response> {
  const { email, password } = (await request.json()) as { email?: string; password?: string };
  if (!email || !password) return text("Faltan email o password", 400);
  const row = await env.DB.prepare(
    "SELECT email, pw_hash, pw_salt, iterations FROM auth WHERE id = 1")
    .first<{ email: string; pw_hash: string; pw_salt: string; iterations: number }>();
  if (!row) return text("No hay cuenta configurada", 401);
  const candidate = await derivePassword(password, base64ToBytes(row.pw_salt), row.iterations);
  const ok = constantTimeEqual(candidate, row.pw_hash)
    && email.trim().toLowerCase() === row.email;
  if (!ok) return text("Credenciales inválidas", 401);
  return json({ token: env.SYNC_TOKEN });
}

/** Nombre de archivo de media seguro: UUID.ext, sin rutas ni trucos. */
function safeMediaName(name: string): string | null {
  const decoded = decodeURIComponent(name);
  return /^[A-Za-z0-9._-]+$/.test(decoded) && !decoded.includes("..") ? decoded : null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const method = request.method.toUpperCase();

    try {
      // ---- Visor público /s/... (sin token) ----------------------------
      if (segments[0] === "s") {
        const token = segments[1];
        if (!token) return text("Not found", 404);
        if (method === "GET" && segments.length === 2) {
          return serveViewer(url.origin, env, token);
        }
        if (method === "GET" && segments.length === 3 && segments[2] === "data") {
          return getSharedData(env, token);
        }
        if ((method === "GET" || method === "HEAD") && segments.length === 4 && segments[2] === "media") {
          return getSharedMedia(env, token, segments[3], method, request);
        }
        return text("Not found", 404);
      }

      // ---- Fuentes públicas /fonts/:name (webfonts de autor) -----------
      if (segments[0] === "fonts" && segments.length === 2 && (method === "GET" || method === "HEAD")) {
        return getFont(env, segments[1], method);
      }

      // ---- Login público: email+contraseña -> token de sync ------------
      if (segments[0] === "login" && segments.length === 1 && method === "POST") {
        return login(request, env);
      }

      // ---- A partir de aquí todo exige el token compartido -------------
      if (!authorized(request, env)) return text("Unauthorized", 401);

      // ---- /auth/setup : fija o cambia la contraseña (requiere token) --
      if (segments[0] === "auth" && segments[1] === "setup" && segments.length === 2 && method === "POST") {
        return setupAuth(request, env);
      }

      // ---- /library ----------------------------------------------------
      if (segments.length === 1 && segments[0] === "library") {
        if (method === "GET") return getLibrary(env);
        if (method === "PUT") return putLibrary(request, env, ctx);
      }

      // ---- /live : WebSocket de avisos en tiempo real ------------------
      if (segments.length === 1 && segments[0] === "live" && method === "GET") {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return text("Expected WebSocket", 426);
        }
        const revision = await currentRevision(env);
        const headers = new Headers(request.headers);
        headers.set("x-revision", String(revision));
        return liveHub(env).fetch(new Request(request, { headers }));
      }

      // ---- /revision : sólo el número de revisión (sondeo barato) ------
      if (segments.length === 1 && segments[0] === "revision" && method === "GET") {
        return getRevision(env);
      }

      // ---- /usage ------------------------------------------------------
      if (segments.length === 1 && segments[0] === "usage" && method === "GET") {
        return getUsage(env);
      }

      // ---- /media , /media/:name ---------------------------------------
      if (segments[0] === "media") {
        if (segments.length === 1 && method === "GET") return listMedia(env);
        if (segments.length === 2) {
          const name = safeMediaName(segments[1]);
          if (!name) return text("Bad media name", 400);
          if (method === "HEAD") return headMedia(env, name);
          if (method === "GET") return getMedia(env, name);
          if (method === "PUT") return putMedia(request, env, name);
          if (method === "DELETE") return deleteMedia(env, name);
        }
      }

      // ---- /share , /share/:boardId ------------------------------------
      if (segments[0] === "share") {
        if (segments.length === 1 && method === "POST") return createShare(request, env);
        if (segments.length === 2) {
          if (method === "GET") return getShare(env, segments[1]);
          if (method === "DELETE") return deleteShare(env, segments[1]);
        }
      }

      // ---- /inbox , /inbox/:id -----------------------------------------
      if (segments[0] === "inbox") {
        if (segments.length === 1) {
          if (method === "GET") return listInbox(env);
          if (method === "POST") return addInbox(request, env);
        }
        if (segments.length === 2 && method === "DELETE") {
          return deleteInbox(env, segments[1], url);
        }
      }

      return text("Not found", 404);
    } catch (err) {
      return text(`Error: ${(err as Error).message}`, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// ---------------------------------------------------------------------------
// library
// ---------------------------------------------------------------------------

/** Prefijo en R2 del documento. Lleva "/", así que nunca choca con un nombre de media (UUID.ext,
 *  que `safeMediaName` valida sin barras) y `listMedia` lo excluye. */
const LIBRARY_PREFIX = "_library/";
/** Marca en la columna `json` de D1 que indica que el documento está en R2 bajo esa clave. */
const R2_MARKER = "@r2:";
/** Revisiones anteriores que se conservan en R2 como historial de respaldo. */
const KEEP_REVISIONS = 30;

const libraryKey = (revision: number) => `${LIBRARY_PREFIX}rev-${String(revision).padStart(10, "0")}.json`;

/** Lee la biblioteca actual (de R2, o de D1 si es una fila antigua guardada en línea). */
async function readLibrary(env: Env): Promise<{ revision: number; json: string } | null> {
  const row = await env.DB.prepare("SELECT revision, json FROM library WHERE id = ?")
    .bind(LIBRARY_ID)
    .first<{ revision: number; json: string }>();
  if (!row) return null;
  if (!row.json.startsWith(R2_MARKER)) return row;
  const obj = await env.MEDIA.get(row.json.slice(R2_MARKER.length));
  if (!obj) throw new Error(`Falta en R2 el documento de la revisión ${row.revision}`);
  return { revision: row.revision, json: await obj.text() };
}

async function currentRevision(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT revision FROM library WHERE id = ?")
    .bind(LIBRARY_ID)
    .first<{ revision: number }>();
  return row?.revision ?? 0;
}

async function getLibrary(env: Env): Promise<Response> {
  const lib = await readLibrary(env);
  if (!lib) return text("No library yet", 404);
  return json(lib);
}

/** Sólo la revisión actual (0 si aún no hay documento). Sondeo barato para la sincronización en vivo:
 *  el cliente la compara con la que conoce y sólo baja el documento entero si cambió. */
async function getRevision(env: Env): Promise<Response> {
  return json({ revision: await currentRevision(env) });
}

const liveHub = (env: Env) => env.LIVE.get(env.LIVE.idFromName(LIBRARY_ID));

/** Borra de R2 las revisiones más viejas que las últimas `KEEP_REVISIONS`. */
async function pruneLibraryHistory(env: Env, latest: number): Promise<void> {
  if (latest <= KEEP_REVISIONS) return;
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ prefix: LIBRARY_PREFIX, cursor, limit: 1000 });
    for (const obj of page.objects) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const cutoff = libraryKey(latest - KEEP_REVISIONS);
  const old = keys.filter((k) => k < cutoff);
  for (let i = 0; i < old.length; i += 1000) await env.MEDIA.delete(old.slice(i, i + 1000));
}

type WithId = { id?: string; modifiedAt?: number };

/** Colapsa un array de elementos con el mismo id, conservando por id el de mayor `modifiedAt` (en
 *  empate, el primero), respetando el orden de primera aparición. Devuelve null si no había duplicados. */
function dedupeById<T extends WithId>(arr: T[]): T[] | null {
  const byId = new Map<string, T>();
  const order: string[] = [];
  for (const el of arr) {
    const id = el?.id;
    if (id == null) continue;
    const prev = byId.get(id);
    if (prev === undefined) {
      byId.set(id, el);
      order.push(id);
    } else {
      const a = typeof el.modifiedAt === "number" ? el.modifiedAt : -Infinity;
      const p = typeof prev.modifiedAt === "number" ? prev.modifiedAt : -Infinity;
      if (a > p) byId.set(id, el);
    }
  }
  return order.length === arr.length ? null : order.map((id) => byId.get(id)!);
}

/** Colapsa piezas y notas con el mismo id dentro de cada tablero. Blindaje del servidor: una versión
 *  vieja de la app concatenaba piezas (y notas) sin deduplicar y las subía duplicadas en cada ronda
 *  (×2, ×4, …), inflando el documento, repitiendo las fotos y disparando el conteo de notas a decenas
 *  de miles. Deduplicar al escribir impide que ningún cliente —por viejo que sea— vuelva a corromper
 *  el documento. Devuelve el JSON saneado (o el original si no se tocó nada). */
function dedupeLibraryJSON(jsonStr: string): string {
  let lib: { boards?: Array<{ items?: WithId[]; notes?: WithId[] }> };
  try {
    lib = JSON.parse(jsonStr);
  } catch {
    return jsonStr; // si no parsea, se guarda tal cual (no es tarea del Worker validar el esquema)
  }
  if (!lib || !Array.isArray(lib.boards)) return jsonStr;
  let changed = false;
  for (const board of lib.boards) {
    if (Array.isArray(board.items)) {
      const deduped = dedupeById(board.items);
      if (deduped) { board.items = deduped; changed = true; }
    }
    if (Array.isArray(board.notes)) {
      const deduped = dedupeById(board.notes);
      if (deduped) { board.notes = deduped; changed = true; }
    }
  }
  return changed ? JSON.stringify(lib) : jsonStr;
}

async function putLibrary(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: { baseRevision?: number; json?: string };
  try {
    body = (await request.json()) as { baseRevision?: number; json?: string };
  } catch {
    return text("El cuerpo no es JSON válido", 400);
  }
  if (typeof body.json !== "string") return text("Missing json", 400);
  body.json = dedupeLibraryJSON(body.json);

  const currentRev = await currentRevision(env);

  // Control optimista: el cliente debe basarse en la revisión que conoce.
  if ((body.baseRevision ?? 0) !== currentRev) {
    const latest = await getLibrary(env);
    return new Response(await latest.text(), { status: 409, headers: latest.headers });
  }

  const nextRevision = currentRev + 1;
  const now = new Date().toISOString();
  const key = libraryKey(nextRevision);

  // 1) El documento va a R2 con una clave por revisión (no pisa la vigente).
  await env.MEDIA.put(key, body.json, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: { revision: String(nextRevision), savedAt: now },
  });

  // 2) D1 apunta a la nueva revisión sólo si nadie se adelantó (compare-and-swap).
  const pointer = R2_MARKER + key;
  const result = currentRev === 0
    ? await env.DB.prepare(
        "INSERT INTO library (id, revision, json, updated_at) VALUES (?1, ?2, ?3, ?4) " +
          "ON CONFLICT(id) DO NOTHING",
      ).bind(LIBRARY_ID, nextRevision, pointer, now).run()
    : await env.DB.prepare(
        "UPDATE library SET revision = ?2, json = ?3, updated_at = ?4 WHERE id = ?1 AND revision = ?5",
      ).bind(LIBRARY_ID, nextRevision, pointer, now, currentRev).run();

  if (!result.meta.changes) {
    // Otro equipo guardó entre medio: descartamos nuestra copia y respondemos conflicto.
    ctx.waitUntil(env.MEDIA.delete(key));
    const latest = await getLibrary(env);
    return new Response(await latest.text(), { status: 409, headers: latest.headers });
  }

  ctx.waitUntil(Promise.all([
    liveHub(env).broadcast(nextRevision).catch(() => {}),
    pruneLibraryHistory(env, nextRevision).catch(() => {}),
  ]));
  return json({ revision: nextRevision });
}

// ---------------------------------------------------------------------------
// media (R2)
// ---------------------------------------------------------------------------

async function headMedia(env: Env, name: string): Promise<Response> {
  const obj = await env.MEDIA.head(name);
  return new Response(null, { status: obj ? 200 : 404 });
}

async function getMedia(env: Env, name: string): Promise<Response> {
  const obj = await env.MEDIA.get(name);
  if (!obj) return text("Not found", 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  return new Response(obj.body, { headers });
}

async function putMedia(request: Request, env: Env, name: string): Promise<Response> {
  if (!request.body) return text("Empty body", 400);
  await env.MEDIA.put(name, request.body, {
    httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" },
  });
  return json({ ok: true });
}

async function deleteMedia(env: Env, name: string): Promise<Response> {
  await env.MEDIA.delete(name);   // idempotente: borrar algo inexistente no es error
  return json({ ok: true });
}

async function listMedia(env: Env): Promise<Response> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ cursor, limit: 1000 });
    for (const obj of page.objects) if (!obj.key.startsWith(LIBRARY_PREFIX)) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return json({ keys });
}

/** Almacenamiento usado en R2: número de objetos y bytes totales (suma recorriendo R2). */
async function getUsage(env: Env): Promise<Response> {
  let count = 0;
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ cursor, limit: 1000 });
    for (const obj of page.objects) {
      count++;
      bytes += obj.size;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return json({ count, bytes });
}

// ---------------------------------------------------------------------------
// compartir (autenticado)
// ---------------------------------------------------------------------------

/** Da (o reutiliza) un token público para un tablero. Idempotente: un tablero, un token. */
async function createShare(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as { boardId?: string };
  const boardId = body.boardId;
  if (typeof boardId !== "string" || !boardId) return text("Missing boardId", 400);

  const existing = await env.DB.prepare("SELECT token FROM shared WHERE board_id = ?")
    .bind(boardId)
    .first<{ token: string }>();
  if (existing) return json({ token: existing.token });

  const token = crypto.randomUUID().replace(/-/g, "");
  await env.DB.prepare("INSERT INTO shared (token, board_id, created_at) VALUES (?1, ?2, ?3)")
    .bind(token, boardId, new Date().toISOString())
    .run();
  return json({ token });
}

async function getShare(env: Env, boardId: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT token FROM shared WHERE board_id = ?")
    .bind(boardId)
    .first<{ token: string }>();
  return row ? json({ token: row.token }) : text("Not shared", 404);
}

async function deleteShare(env: Env, boardId: string): Promise<Response> {
  await env.DB.prepare("DELETE FROM shared WHERE board_id = ?").bind(boardId).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// bandeja de entrada (autenticado)
// ---------------------------------------------------------------------------

type InboxRow = {
  id: string; media: string; source_url: string | null;
  kind: string; w: number | null; h: number | null; created_at: string;
};

/** Lista lo que espera en la bandeja, de lo más reciente a lo más antiguo. */
async function listInbox(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT id, media, source_url, kind, w, h, created_at FROM inbox ORDER BY created_at DESC",
  ).all<InboxRow>();
  const items = (results ?? []).map((r) => ({
    id: r.id,
    media: r.media,
    sourceUrl: r.source_url ?? undefined,
    kind: r.kind,
    w: r.w ?? undefined,
    h: r.h ?? undefined,
    createdAt: r.created_at,
  }));
  return json({ items });
}

/** Añade una captura a la bandeja. El archivo ya debe estar subido a R2 (`PUT /media/:name`). */
async function addInbox(request: Request, env: Env): Promise<Response> {
  const body = (await request.json()) as {
    media?: string; sourceUrl?: string; kind?: string; w?: number; h?: number;
  };
  const media = body.media ? safeMediaName(body.media) : null;
  if (!media) return text("Missing or bad media", 400);
  const id = crypto.randomUUID().replace(/-/g, "");
  const kind = body.kind === "video" ? "video" : "image";
  await env.DB.prepare(
    "INSERT INTO inbox (id, media, source_url, kind, w, h, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
  )
    .bind(id, media, body.sourceUrl ?? null, kind, body.w ?? null, body.h ?? null, new Date().toISOString())
    .run();
  return json({ id });
}

/** Consume una fila de la bandeja (idempotente). Con `?media=delete`, borra también el objeto de R2:
 *  lo usa la app al *descartar* una captura (si se importa a un tablero, el archivo se conserva porque
 *  la biblioteca pasa a referenciarlo). */
async function deleteInbox(env: Env, id: string, url: URL): Promise<Response> {
  if (url.searchParams.get("media") === "delete") {
    const row = await env.DB.prepare("SELECT media FROM inbox WHERE id = ?")
      .bind(id)
      .first<{ media: string }>();
    if (row?.media) await env.MEDIA.delete(row.media);
  }
  await env.DB.prepare("DELETE FROM inbox WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// visor público (sin token)
// ---------------------------------------------------------------------------

type SharedItem = Record<string, unknown> & { kind?: string; media?: string };
type SharedBoard = { name?: string; items?: SharedItem[] };

/** Resuelve el token -> tablero vivo leído de la fila `library`. null si no existe. */
async function resolveSharedBoard(env: Env, token: string): Promise<SharedBoard | null> {
  const share = await env.DB.prepare("SELECT board_id FROM shared WHERE token = ?")
    .bind(token)
    .first<{ board_id: string }>();
  if (!share) return null;
  const row = await readLibrary(env);
  if (!row) return null;
  const library = JSON.parse(row.json) as { boards?: SharedBoard[] & { id?: string }[] };
  const board = (library.boards ?? []).find((b) => (b as { id?: string }).id === share.board_id);
  return board ?? null;
}

/** Solo las piezas que el visor sabe dibujar (se omiten las carpetas `board`). */
const VIEWABLE_KINDS = new Set(["image", "video", "note", "text", "frame"]);

async function getSharedData(env: Env, token: string): Promise<Response> {
  const board = await resolveSharedBoard(env, token);
  if (!board) return text("Not found", 404);
  const items = (board.items ?? []).filter((i) => VIEWABLE_KINDS.has(String(i.kind)));
  return json({ name: board.name ?? "Moodboard", items });
}

/** Tipo MIME de imagen según la extensión del archivo (los nombres son UUID.ext). */
function imageMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const table: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", heic: "image/heic", heif: "image/heif",
    tif: "image/tiff", tiff: "image/tiff", bmp: "image/bmp", svg: "image/svg+xml",
  };
  return table[ext] ?? "application/octet-stream";
}

/** Extensiones de video que el visor reproduce. */
const VIDEO_EXT = new Set(["mp4", "m4v", "mov", "webm", "ogv"]);

function isVideoName(name: string): boolean {
  return VIDEO_EXT.has(name.split(".").pop()?.toLowerCase() ?? "");
}

/** Tipo MIME de video según la extensión. */
function videoMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const table: Record<string, string> = {
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime",
    webm: "video/webm", ogv: "video/ogg",
  };
  return table[ext] ?? "application/octet-stream";
}

async function getSharedMedia(
  env: Env, token: string, rawName: string, method: string, request: Request,
): Promise<Response> {
  const name = safeMediaName(rawName);
  if (!name) return text("Bad media name", 400);
  const board = await resolveSharedBoard(env, token);
  if (!board) return text("Not found", 404);
  // Solo medios que el propio tablero usa: así el link no deja enumerar R2.
  const referenced = new Set((board.items ?? []).map((i) => i.media).filter(Boolean));
  if (!referenced.has(name)) return text("Not found", 404);

  // Video: servir con su tipo y soporte de Range (seek y reproducción progresiva).
  if (isVideoName(name)) return getSharedVideo(env, name, method, request);

  const obj = await env.MEDIA.get(name);
  if (!obj) return text("Not found", 404);
  // Importante: forzamos un Content-Type de imagen. En R2 las fotos están guardadas como
  // application/octet-stream, y los crawlers (Instagram, WhatsApp) descartan la miniatura si
  // el tipo no es image/*. Los navegadores lo adivinan, pero las redes sociales no.
  const headers = new Headers();
  headers.set("content-type", imageMime(name));
  headers.set("etag", obj.httpEtag);
  headers.set("cache-control", "public, max-age=3600");
  return new Response(method === "HEAD" ? null : obj.body, { headers });
}

/** Sirve un video con `Accept-Ranges` y respuesta parcial (206) si el navegador pide un rango. */
async function getSharedVideo(env: Env, name: string, method: string, request: Request): Promise<Response> {
  const mime = videoMime(name);
  const rangeHeader = request.headers.get("range");

  // HEAD o sin Range: objeto completo (200).
  if (method === "HEAD" || !rangeHeader) {
    const obj = await env.MEDIA.get(name);
    if (!obj) return text("Not found", 404);
    const headers = new Headers();
    headers.set("content-type", mime);
    headers.set("etag", obj.httpEtag);
    headers.set("accept-ranges", "bytes");
    headers.set("content-length", String(obj.size));
    headers.set("cache-control", "public, max-age=3600");
    return new Response(method === "HEAD" ? null : obj.body, { headers });
  }

  // Range: "bytes=inicio-fin" (fin opcional). Pedimos a R2 sólo ese tramo y respondemos 206.
  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  const head = await env.MEDIA.head(name);
  if (!head) return text("Not found", 404);
  const total = head.size;
  const start = match && match[1] ? parseInt(match[1], 10) : 0;
  const end = match && match[2] ? parseInt(match[2], 10) : total - 1;
  if (isNaN(start) || isNaN(end) || start > end || start >= total) {
    return new Response("Range Not Satisfiable", {
      status: 416, headers: { "content-range": `bytes */${total}` },
    });
  }
  const obj = await env.MEDIA.get(name, { range: { offset: start, length: end - start + 1 } });
  if (!obj) return text("Not found", 404);
  const headers = new Headers();
  headers.set("content-type", mime);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("content-range", `bytes ${start}-${end}/${total}`);
  headers.set("content-length", String(end - start + 1));
  headers.set("cache-control", "public, max-age=3600");
  return new Response(obj.body, { status: 206, headers });
}

/** Imagen de portada para la vista previa del enlace: la elegida por el usuario o la primera foto.
 *  Si no hay portada elegida, prefiere un formato que las redes previsualizan bien (jpg/png/gif). */
function coverMedia(board: SharedBoard): string | null {
  const items = board.items ?? [];
  const chosen = (board as { cover?: string }).cover;
  if (chosen && items.some((i) => i.media === chosen)) return chosen;
  const medias = items.map((i) => i.media).filter(Boolean) as string[];
  const safe = /\.(jpe?g|png|gif)$/i;
  // La portada OG debe ser una imagen (las redes no previsualizan video); nunca un archivo de video.
  return medias.find((m) => safe.test(m)) ?? medias.find((m) => !isVideoName(m)) ?? null;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

/** Fuentes que se ven igual en la web: nombre de familia (como en macOS) -> spec de Google Fonts.
 *  Para que una fuente del tablero se vea en el navegador, debe estar en esta lista (y el usuario
 *  debe tenerla instalada en su Mac para usarla en la app). El visor solo carga las que se usan. */
const WEB_FONTS: Record<string, string> = {
  "Inter": "Inter:wght@400;600;700",
  "Poppins": "Poppins:wght@400;600;700",
  "Montserrat": "Montserrat:wght@400;600;700",
  "Playfair Display": "Playfair+Display:wght@400;600;700",
  "Lora": "Lora:wght@400;600;700",
  "Roboto Mono": "Roboto+Mono:wght@400;600;700",
  "Caveat": "Caveat:wght@400;700",
  "Bebas Neue": "Bebas+Neue",
};

/** Fuentes de autor autoservidas desde R2 (clave `fonts/<archivo>`): nombre de familia (como en
 *  macOS) -> archivo. Deben coincidir con `WebFonts.customFamilies` de la app. */
const CUSTOM_FONTS: Record<string, string> = {
  "Anaktoria": "Anaktoria.ttf",
  "ASTREVA": "Astreva.ttf",
};

/** <link> de Google Fonts + <style> con @font-face de las fuentes de autor que usa el tablero. */
function fontLinks(board: SharedBoard | null): string {
  const used = new Set((board?.items ?? []).map((i) => (i as { fontFamily?: string }).fontFamily).filter(Boolean));

  let out = "";
  const specs = Object.keys(WEB_FONTS).filter((f) => used.has(f)).map((f) => WEB_FONTS[f]);
  if (specs.length > 0) {
    const href = "https://fonts.googleapis.com/css2?" + specs.map((s) => "family=" + s).join("&") + "&display=swap";
    out +=
      '<link rel="preconnect" href="https://fonts.googleapis.com">' +
      '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
      '<link rel="stylesheet" href="' + href + '">';
  }

  const faces = Object.keys(CUSTOM_FONTS)
    .filter((f) => used.has(f))
    .map((f) => '@font-face{font-family:"' + f + '";src:url("/fonts/' + CUSTOM_FONTS[f] +
      '") format("truetype");font-display:swap;}');
  if (faces.length > 0) out += "<style>" + faces.join("") + "</style>";

  return out;
}

/** Tipo MIME de una fuente según su extensión. */
function fontMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const table: Record<string, string> = {
    ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
  };
  return table[ext] ?? "application/octet-stream";
}

/** Sirve una fuente de autor desde R2 (clave `fonts/<name>`). Pública, cacheable. */
async function getFont(env: Env, rawName: string, method: string): Promise<Response> {
  const name = safeMediaName(rawName);
  if (!name) return text("Bad name", 400);
  const obj = await env.MEDIA.get("fonts/" + name);
  if (!obj) return text("Not found", 404);
  const headers = new Headers();
  headers.set("content-type", fontMime(name));
  headers.set("etag", obj.httpEtag);
  headers.set("cache-control", "public, max-age=604800");
  headers.set("access-control-allow-origin", "*");
  return new Response(method === "HEAD" ? null : obj.body, { headers });
}

/** Sirve la página del visor con metadatos Open Graph por tablero (vista previa en redes). */
async function serveViewer(origin: string, env: Env, token: string): Promise<Response> {
  const board = await resolveSharedBoard(env, token);
  const title = escapeHtml(board?.name || "Moodboard");
  const pageURL = origin + "/s/" + token;
  const cover = board ? coverMedia(board) : null;
  const image = cover ? origin + "/s/" + token + "/media/" + encodeURIComponent(cover) : "";

  const meta =
    `<title>${title}</title>\n` +
    `<meta property="og:type" content="website">\n` +
    `<meta property="og:title" content="${title}">\n` +
    `<meta property="og:description" content="Mira este tablero en Moodboard">\n` +
    `<meta property="og:url" content="${pageURL}">\n` +
    (image ? `<meta property="og:image" content="${image}">\n` : "") +
    `<meta name="twitter:card" content="summary_large_image">\n` +
    `<meta name="twitter:title" content="${title}">\n` +
    (image ? `<meta name="twitter:image" content="${image}">\n` : "");

  return new Response(VIEWER_HTML.replace("__META__", meta).replace("__FONTS__", fontLinks(board)), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------------
// página del visor (HTML autocontenido; sin dependencias externas)
// ---------------------------------------------------------------------------

const VIEWER_HTML = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
__META__
__FONTS__
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  #viewport { position: fixed; inset: 0; background-color: #ececee;
    background-image: radial-gradient(circle, rgba(0,0,0,0.13) 1.3px, transparent 1.4px);
    background-size: 24px 24px; cursor: grab; touch-action: none; }
  #viewport.grabbing { cursor: grabbing; }
  /* El tablero es plano: las piezas no reciben eventos, así cualquier arrastre desplaza el
     lienzo y nunca se selecciona ni se arrastra una imagen suelta. */
  #surface { position: absolute; top: 0; left: 0; transform-origin: 0 0; pointer-events: none; }
  .item { position: absolute; overflow: hidden; pointer-events: none; }
  .item img { display: block; position: absolute; top: 0; left: 0;
    -webkit-user-drag: none; user-drag: none; }
  /* El video sí recibe eventos (sus controles deben responder), al revés que el resto del lienzo. */
  .item video { display: block; width: 100%; height: 100%; object-fit: cover;
    border-radius: 4px; background: #000; pointer-events: auto; }
  .note { border-radius: 8px; padding: 12px; color: rgba(0,0,0,0.85);
    white-space: pre-wrap; word-break: break-word; box-shadow: 0 4px 8px rgba(0,0,0,0.3); }
  .text { padding: 4px 5px; white-space: pre-wrap; word-break: break-word; }
  .frame { border-radius: 8px; padding: 5px; box-shadow: 0 4px 10px rgba(0,0,0,0.35);
    display: flex; flex-direction: column; }
  .frame .pic { position: relative; flex: 1; border-radius: 5px; overflow: hidden; }
  .frame .cap { height: 34px; padding: 0 6px; display: flex; align-items: center;
    font-size: 12px; color: #111; overflow: hidden; }
  #title { position: fixed; top: 14px; left: 16px; padding: 6px 12px; border-radius: 999px;
    background: rgba(255,255,255,0.85); backdrop-filter: blur(8px); font-size: 13px;
    font-weight: 600; color: #222; box-shadow: 0 2px 6px rgba(0,0,0,0.12); max-width: 60vw;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #msg { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    color: #777; font-size: 15px; }
  #zoom { position: fixed; right: 14px; bottom: 14px; display: flex; gap: 6px; user-select: none; }
  #zoom button { border: none; background: rgba(255,255,255,0.9); backdrop-filter: blur(8px);
    box-shadow: 0 2px 6px rgba(0,0,0,0.15); border-radius: 10px; min-width: 42px; height: 42px;
    font-size: 18px; color: #222; cursor: pointer; padding: 0 12px; line-height: 1; }
  #zoom button:active { background: #dcdcdc; }
</style>
</head>
<body>
<div id="viewport"><div id="surface"></div></div>
<div id="title"></div>
<div id="msg">Cargando…</div>
<div id="zoom">
  <button id="zout" aria-label="Alejar">&#8722;</button>
  <button id="zfit">Ajustar</button>
  <button id="zin" aria-label="Acercar">+</button>
</div>
<script>
(function () {
  var PATH = location.pathname.split('/').filter(Boolean);
  var TOKEN = PATH[1];
  var MEDIA = '/s/' + TOKEN + '/media/';
  var DATA = '/s/' + TOKEN + '/data';
  var SYS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  var viewport = document.getElementById('viewport');
  var surface = document.getElementById('surface');
  var titleEl = document.getElementById('title');
  var msgEl = document.getElementById('msg');

  // Tablero plano: sin menú contextual (guardar/copiar) ni arrastre nativo de imágenes.
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  document.addEventListener('dragstart', function (e) { e.preventDefault(); });

  function fontFamily(it) { return it.fontFamily ? '"' + it.fontFamily + '", ' + SYS : SYS; }
  function hex(h, fb) { return '#' + (h || fb); }

  function normCrop(c) {
    if (!c) return null;
    if (Array.isArray(c)) {
      if (c.length === 4 && typeof c[0] === 'number') return { x: c[0], y: c[1], w: c[2], h: c[3] };
      if (c.length === 2 && Array.isArray(c[0])) return { x: c[0][0], y: c[0][1], w: c[1][0], h: c[1][1] };
    }
    if (typeof c === 'object') {
      if (c.origin && c.size) return { x: c.origin.x, y: c.origin.y, w: c.size.width, h: c.size.height };
      if ('x' in c && 'width' in c) return { x: c.x, y: c.y, w: c.width, h: c.height };
    }
    return null;
  }

  // Replica CroppedImage: cubre el marco mostrando solo la zona recortada.
  function placeImage(img, boxW, boxH, crop) {
    var natW = img.naturalWidth || boxW, natH = img.naturalHeight || boxH;
    if (!crop) {
      var s0 = Math.max(boxW / natW, boxH / natH);
      var dw0 = natW * s0, dh0 = natH * s0;
      img.style.width = dw0 + 'px'; img.style.height = dh0 + 'px';
      img.style.transform = 'translate(' + (-(dw0 - boxW) / 2) + 'px,' + (-(dh0 - boxH) / 2) + 'px)';
      return;
    }
    var cw = Math.max(crop.w * natW, 1), ch = Math.max(crop.h * natH, 1);
    var s = Math.max(boxW / cw, boxH / ch);
    var dw = natW * s, dh = natH * s;
    var ox = -crop.x * natW * s - (cw * s - boxW) / 2;
    var oy = -crop.y * natH * s - (ch * s - boxH) / 2;
    img.style.width = dw + 'px'; img.style.height = dh + 'px';
    img.style.transform = 'translate(' + ox + 'px,' + oy + 'px)';
  }

  function imageEl(it, boxW, boxH) {
    var img = document.createElement('img');
    var crop = normCrop(it.crop);
    img.src = MEDIA + it.media;
    img.onload = function () { placeImage(img, boxW, boxH, crop); };
    return img;
  }

  function render(items) {
    items.sort(function (a, b) { return (a.z || 0) - (b.z || 0); });
    items.forEach(function (it) {
      var el = document.createElement('div');
      el.className = 'item';
      el.style.left = it.x + 'px';
      el.style.top = it.y + 'px';
      el.style.width = it.w + 'px';
      el.style.height = it.h + 'px';
      el.style.zIndex = String(it.z || 0);

      if (it.kind === 'image') {
        if (it.media) el.appendChild(imageEl(it, it.w, it.h));
      } else if (it.kind === 'video') {
        if (it.media) {
          var vid = document.createElement('video');
          vid.src = MEDIA + it.media;
          vid.controls = true;
          vid.playsInline = true;
          vid.preload = 'metadata';
          el.appendChild(vid);
        }
      } else if (it.kind === 'note') {
        el.classList.add('note');
        el.style.background = hex(it.colorHex, 'FFE9A8');
        el.style.fontFamily = fontFamily(it);
        el.style.fontSize = (it.fontSize || 14) + 'px';
        el.textContent = it.text || '';
      } else if (it.kind === 'text') {
        el.classList.add('text');
        el.style.color = it.textColorHex ? hex(it.textColorHex) : '#1C1C1E';
        el.style.fontFamily = fontFamily(it);
        el.style.fontSize = (it.fontSize || 12) + 'px';
        el.textContent = it.text || '';
      } else if (it.kind === 'frame') {
        el.classList.add('frame');
        el.style.background = hex(it.colorHex, 'FFE9A8');
        var pic = document.createElement('div');
        pic.className = 'pic';
        if (it.media) pic.appendChild(imageEl(it, it.w - 10, it.h - 44));
        var cap = document.createElement('div');
        cap.className = 'cap';
        cap.textContent = it.text || '';
        el.appendChild(pic);
        el.appendChild(cap);
      }
      surface.appendChild(el);
    });
  }

  var tx = 0, ty = 0, scale = 1;
  function apply() {
    surface.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    viewport.style.backgroundPosition = tx + 'px ' + ty + 'px';
    viewport.style.backgroundSize = (24 * scale) + 'px ' + (24 * scale) + 'px';
  }

  function fit(items) {
    if (!items.length) { apply(); return; }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    items.forEach(function (it) {
      minX = Math.min(minX, it.x); minY = Math.min(minY, it.y);
      maxX = Math.max(maxX, it.x + it.w); maxY = Math.max(maxY, it.y + it.h);
    });
    var vw = viewport.clientWidth, vh = viewport.clientHeight, pad = 60;
    var bw = Math.max(maxX - minX, 1), bh = Math.max(maxY - minY, 1);
    scale = Math.min((vw - pad * 2) / bw, (vh - pad * 2) / bh, 1);
    tx = (vw - bw * scale) / 2 - minX * scale;
    ty = (vh - bh * scale) / 2 - minY * scale;
    apply();
  }

  // Zoom manteniendo fijo el punto (cx, cy) de la pantalla.
  function zoomAround(cx, cy, factor) {
    var next = Math.min(4, Math.max(0.1, scale * factor));
    var wx = (cx - tx) / scale, wy = (cy - ty) / scale;
    tx = cx - wx * next; ty = cy - wy * next; scale = next; apply();
  }

  // Un solo dedo/ratón desplaza; dos dedos hacen pellizco (zoom) y arrastran a la vez.
  var pointers = new Map();
  var pinchDist = 0, pinchMid = null;
  function twoPointers() {
    var p = Array.from(pointers.values());
    var dx = p[0].x - p[1].x, dy = p[0].y - p[1].y;
    return { dist: Math.hypot(dx, dy), mid: { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 } };
  }
  viewport.addEventListener('pointerdown', function (e) {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    viewport.setPointerCapture(e.pointerId);
    viewport.classList.add('grabbing');
    if (pointers.size === 2) { var d = twoPointers(); pinchDist = d.dist; pinchMid = d.mid; }
  });
  viewport.addEventListener('pointermove', function (e) {
    if (!pointers.has(e.pointerId)) return;
    var prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      tx += e.clientX - prev.x; ty += e.clientY - prev.y; apply();
    } else if (pointers.size === 2) {
      var d = twoPointers();
      if (pinchDist > 0) zoomAround(d.mid.x, d.mid.y, d.dist / pinchDist);
      if (pinchMid) { tx += d.mid.x - pinchMid.x; ty += d.mid.y - pinchMid.y; apply(); }
      pinchDist = d.dist; pinchMid = d.mid;
    }
  });
  function dropPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) { pinchDist = 0; pinchMid = null; }
    if (pointers.size === 0) viewport.classList.remove('grabbing');
  }
  viewport.addEventListener('pointerup', dropPointer);
  viewport.addEventListener('pointercancel', dropPointer);

  // Rueda del ratón o pellizco del trackpad (llega como wheel + ctrl).
  viewport.addEventListener('wheel', function (e) {
    e.preventDefault();
    var factor = e.ctrlKey ? (1 - e.deltaY * 0.01) : (1 - e.deltaY * 0.0015);
    zoomAround(e.clientX, e.clientY, factor);
  }, { passive: false });

  // Botones de zoom (hacen zoom hacia el centro de la pantalla).
  var ITEMS = [];
  function centerZoom(factor) { zoomAround(viewport.clientWidth / 2, viewport.clientHeight / 2, factor); }
  document.getElementById('zin').onclick = function () { centerZoom(1.25); };
  document.getElementById('zout').onclick = function () { centerZoom(0.8); };
  document.getElementById('zfit').onclick = function () { fit(ITEMS); };

  fetch(DATA)
    .then(function (r) { if (!r.ok) throw new Error('404'); return r.json(); })
    .then(function (data) {
      msgEl.remove();
      document.title = data.name || 'Moodboard';
      titleEl.textContent = data.name || 'Moodboard';
      ITEMS = data.items || [];
      render(ITEMS);
      fit(ITEMS);
    })
    .catch(function () { msgEl.textContent = 'Este tablero ya no está disponible.'; });
})();
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// tiempo real: un Durable Object por biblioteca reparte los avisos de revisión
// ---------------------------------------------------------------------------

/** Mantiene los WebSocket de los equipos conectados y les avisa de cada revisión nueva. Usa la API
 *  de hibernación: mientras no hay avisos, el objeto duerme y no consume. El "ping" de mantenimiento
 *  lo contesta el runtime sin despertarlo. */
export class LiveHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    // Al conectar le contamos la revisión vigente, para que se ponga al día si se perdió algo.
    const revision = Number(request.headers.get("x-revision") ?? "0");
    server.send(JSON.stringify({ type: "revision", revision }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async broadcast(revision: number): Promise<void> {
    const msg = JSON.stringify({ type: "revision", revision });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* socket ya cerrado */ }
    }
  }

  async webSocketMessage(): Promise<void> { /* el cliente no manda nada más que "ping" */ }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* ya cerrado */ }
  }
}
