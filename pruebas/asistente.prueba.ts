// Pruebas de la asistente. No tocan la base de datos ni la API real: la base es un doble en memoria
// y las variables de entorno son inventadas.   →  npm run test:asistente
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// Antes de cargar nada del servidor: en una carpeta sin .env, para que dotenv no traiga el de verdad
process.chdir(os.tmpdir());
Object.assign(process.env, {
  DATABASE_URL: "postgres://nadie@127.0.0.1:1/nada",
  JWT_SECRET: "prueba",
});
delete process.env.ASSISTANT_USER_IDS;

const SRC = path.join(__dirname, "..", "src");
const usuarios = new Map<number, { nombre: string; rol: string; activo: boolean }>([
  [5, { nombre: "Jander", rol: "ADMIN", activo: true }],
  [7, { nombre: "david veloza", rol: "ADMIN", activo: true }],
  [1, { nombre: "Otra admin", rol: "ADMIN", activo: true }],
  [2, { nombre: "Asesor", rol: "ASESOR", activo: true }],
  [3, { nombre: "Cajero", rol: "CAJERO", activo: true }],
]);
const consultas: string[] = [];
const archivoPool = require.resolve(path.join(SRC, "db", "pool"));
require.cache[archivoPool] = {
  id: archivoPool,
  filename: archivoPool,
  loaded: true,
  exports: {
    pool: {
      query: async (sql: string, p: number[]) => {
        consultas.push(sql);
        const u = usuarios.get(p[0]!);
        return { rows: u ? [u] : [] };
      },
    },
  },
} as unknown as NodeJS.Module;

/** El servidor con unas variables de entorno: se vuelve a leer env.ts, como en un arranque. */
async function arrancar(variables: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(variables)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC) && k !== archivoPool) delete require.cache[k];
  const express = require("express") as typeof import("express");
  const { assistantRouter } = require(path.join(SRC, "routes", "assistant.routes")) as typeof import("../src/routes/assistant.routes");
  const app = express();
  app.use(express.json());
  app.use("/api/assistant", assistantRouter);
  const servidor: Server = await new Promise((ok) => {
    const s = app.listen(0, "127.0.0.1", () => ok(s));
  });
  const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/api/assistant`;
  return { url, cerrar: () => (servidor.closeAllConnections(), servidor.close()) };
}

const jwt = require("jsonwebtoken") as typeof import("jsonwebtoken");
const sesion = (id: number, rol: string) => ({ Authorization: `Bearer ${jwt.sign({ id, rol }, "prueba")}` });

describe("acceso a la asistente", () => {
  let s: Awaited<ReturnType<typeof arrancar>>;
  const status = async (headers?: Record<string, string>) => {
    const r = await fetch(`${s.url}/status`, { headers });
    return { codigo: r.status, datos: (await r.json()) as Record<string, unknown> };
  };
  before(async () => {
    s = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: "" });
  });
  after(() => s.cerrar());

  test("sin sesión o con un token malo responde 401", async () => {
    assert.equal((await status()).codigo, 401);
    assert.equal((await status({ Authorization: "Bearer no-es-un-token" })).codigo, 401);
  });

  test("los dos dueños entran y los saluda por su primer nombre", async () => {
    assert.deepEqual(await status(sesion(5, "ADMIN")), { codigo: 200, datos: { nombre: "Sofía", trato: "Jander", configured: false } });
    assert.equal((await status(sesion(7, "ADMIN"))).datos.trato, "David");
  });

  test("un asesor, un cajero u otro ADMIN que no es dueño no entran", async () => {
    for (const [id, rol] of [[2, "ASESOR"], [3, "CAJERO"], [1, "ADMIN"]] as const) {
      assert.equal((await status(sesion(id, rol))).codigo, 403, `usuario ${id}`);
    }
  });

  test("un dueño desactivado o que ya no es ADMIN no entra, aunque su token diga ADMIN", async () => {
    const antes = usuarios.get(7)!;
    for (const cambio of [{ activo: false }, { rol: "ASESOR" }]) {
      usuarios.set(7, { ...antes, ...cambio });
      assert.equal((await status(sesion(7, "ADMIN"))).codigo, 403, JSON.stringify(cambio));
    }
    usuarios.delete(7);
    assert.equal((await status(sesion(7, "ADMIN"))).codigo, 403);
    usuarios.set(7, antes);
  });

  test("solo lee la tabla", () => {
    assert.ok(consultas.length > 0);
    assert.ok(consultas.every((q) => /^\s*SELECT\b/i.test(q)));
  });
});

describe("la clave de la IA", () => {
  test("el servidor arranca sin ella y con ella vacía, y nunca la devuelve", async () => {
    for (const [clave, configurada] of [[undefined, false], ["", false], ["   ", false], ["sk-ant-secreta-123", true]] as const) {
      const s = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: clave });
      try {
        const texto = await (await fetch(`${s.url}/status`, { headers: sesion(5, "ADMIN") })).text();
        assert.equal(JSON.parse(texto).configured, configurada, String(clave));
        assert.doesNotMatch(texto, /sk-ant/);
      } finally {
        s.cerrar();
      }
    }
  });

  test("ASSISTANT_USER_IDS cambia la lista, sin abrirle a quien no es ADMIN", async () => {
    const s = await arrancar({ ASSISTANT_USER_IDS: " 1, 2 ,x", ASSISTANT_ANTHROPIC_API_KEY: "" });
    try {
      const codigo = async (id: number) => (await fetch(`${s.url}/status`, { headers: sesion(id, "ADMIN") })).status;
      assert.equal(await codigo(1), 200);
      assert.equal(await codigo(2), 403);
      assert.equal(await codigo(5), 403);
    } finally {
      s.cerrar();
      delete process.env.ASSISTANT_USER_IDS;
    }
  });
});
