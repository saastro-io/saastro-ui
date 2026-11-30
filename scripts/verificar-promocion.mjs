// Copia del verificador de saastro-hub (docs/promover-contrato.md de la office). Solo `node:crypto` y `git`.
// Va ANTES de instalar y desplegar; si no sale con 0, no se publica nada.
// Comprueba que JC firmó con su passkey (clave pública FIJADA aquí) publicar exactamente ESE commit de ESTE proyecto, que la firma no ha caducado, que el commit está en main,
// que ES lo que este job tiene descargado y que `produccion` sigue en él: relanzar la ejecución de B cuando ya se publicó C pondría código viejo encima.
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** La credencial de PRODUCCIÓN de JC (pública). La misma que registro/firma-claves.json de la office: si JC cambia de passkey, hay que cambiarla aquí por PR. */
export const CLAVE = {
  rpId: "firma.saastro.io",
  origin: "https://firma.saastro.io",
  credenciales: [{ credentialId: "SzRolmbDHJoU1u_qU3XJXxf-Y5E", publicKeySpki: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAErZnVLv-WgUx9W5zEmA8XHjY7buu9WWbWuwlPBQ54V121PRZxuU4z5C1ahaaT5LlPrirp14bmuMN6IuJhtxgRNg" }],
};
const VIDA_MAX_MS = 24 * 3600 * 1000;
const SHA = /^[0-9a-f]{40}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const sha256 = (b) => createHash("sha256").update(b).digest();
const claves = (o) => Object.keys(o).sort().join(",");

/**
 * Las entradas tal como llegan del workflow_dispatch: `commit` (el que se va a publicar), `contenido` (los bytes que JC firmó, texto tal cual), `afirmacion` (JSON de los cuatro blobs de WebAuthn)
 * y `firma` (el id: el nombre de la ejecución). `proyecto` y `repo` los pone el WORKFLOW, no quien lo lanza. `enMain(commit)` → true solo si está en main.
 * `cabeza()` → el commit que está descargado para construir y migrar: sin atarlo, se verificaría un commit y saldría otro.
 * `publicado()` → la punta de `produccion` AHORA (la office la avanza al commit antes de lanzar). Si ya está en otro, esta ejecución es vieja.
 * Devuelve { ok: true } o { ok: false, motivo }.
 */
export function verificarPromocion({ commit, contenido, afirmacion, firma, proyecto, repo, enMain, cabeza, publicado, clave = CLAVE, ahora = Date.now() }) {
  const no = (motivo) => ({ ok: false, motivo });
  if (!afirmacion) return no("sin afirmación: nadie ha firmado esto");
  if (!SHA.test(commit ?? "")) return no("el commit a publicar no son 40 caracteres hex");
  if (typeof contenido !== "string" || !contenido || contenido.length > 2048) return no("sin contenido firmado");
  if (!proyecto || !repo) return no("el workflow no dice qué proyecto y qué repo publica");
  // El id va en el nombre de la ejecución: tiene que ser el de ESTE contenido (si no, el nombre mentiría).
  if (firma !== sha256(Buffer.from(contenido, "utf8")).toString("hex")) return no("la entrada «firma» no es el SHA-256 del contenido");

  let c, a;
  try { c = JSON.parse(contenido); } catch { return no("el contenido no es JSON"); }
  try { a = JSON.parse(afirmacion); } catch { return no("la afirmación no es JSON"); }
  if (!c || typeof c !== "object" || claves(c) !== "caduca,detalle,entorno,nonce,pedida,repo,tipo,v" || c.v !== 1) return no("el contenido no tiene la forma esperada (versión 1)");
  if (c.tipo !== "promover") return no(`la firma es de tipo «${String(c.tipo).slice(0, 40)}», no «promover»`);
  if (c.entorno !== "produccion") return no("la firma no es de producción");
  if (c.repo !== repo) return no("la firma es de otro repo");
  const d = c.detalle;
  if (!d || typeof d !== "object" || claves(d) !== "a,de,proyecto,resumen") return no("el detalle no tiene la forma esperada");
  if (d.proyecto !== proyecto) return no(`la firma es para el proyecto «${String(d.proyecto).slice(0, 40)}», no «${proyecto}»`);
  if (d.a !== commit) return no("JC no firmó este commit: «a» no es el que se va a publicar");
  const pedida = Date.parse(c.pedida), caduca = Date.parse(c.caduca);
  if (!(caduca - pedida > 0 && caduca - pedida <= VIDA_MAX_MS)) return no("la vida de la firma no es válida");
  if (!(ahora < caduca)) return no("la firma ha caducado");

  if (!a || typeof a !== "object" || ["credentialId", "authenticatorData", "clientDataJSON", "signature"].some((k) => typeof a[k] !== "string" || !B64URL.test(a[k]))) return no("afirmación mal formada");
  const cred = clave.credenciales.find((x) => x.credentialId === a.credentialId);
  if (!cred) return no("la credencial no es la fijada en el repo");
  const [cliente, auth, rubrica] = ["clientDataJSON", "authenticatorData", "signature"].map((k) => Buffer.from(a[k], "base64url"));
  let cd; try { cd = JSON.parse(cliente.toString("utf8")); } catch { return no("clientDataJSON no es JSON"); }
  if (cd.type !== "webauthn.get") return no("la afirmación no es de firmar (webauthn.get)");
  if (cd.crossOrigin === true) return no("la afirmación se hizo desde un iframe de otro origen");
  if (cd.origin !== clave.origin) return no("la afirmación es de otro origen");
  if (cd.challenge !== sha256(Buffer.from(contenido, "utf8")).toString("base64url")) return no("lo firmado no es este contenido");
  if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(Buffer.from(clave.rpId, "utf8")))) return no("el rpId no es el de la firma");
  if (!(auth[32] & 0x01)) return no("falta la bandera UP (presencia)");
  if (!(auth[32] & 0x04)) return no("falta la bandera UV (verificación de usuario)");
  let vale = false;
  try {
    const publica = createPublicKey({ key: Buffer.from(cred.publicKeySpki, "base64url"), format: "der", type: "spki" });
    vale = publica.asymmetricKeyType === "ec" && publica.asymmetricKeyDetails?.namedCurve === "prime256v1" && verify("sha256", Buffer.concat([auth, sha256(cliente)]), publica, rubrica);
  } catch { vale = false; }
  if (!vale) return no("la firma no verifica con la clave fijada en el repo");

  if (enMain(commit) !== true) return no("el commit no está en main");
  if (cabeza() !== commit) return no("lo descargado para publicar no es el commit firmado (el checkout tiene que ser «ref: <commit>»)");
  if (publicado() !== commit) return no("«produccion» no está en este commit: se ha publicado otra cosa desde que se firmó (o no se puede saber)");
  return { ok: true };
}

/** El commit descargado en esa carpeta; null si no se puede saber. */
export function cabezaConGit({ cwd = process.cwd() } = {}) {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim(); } catch { return null; }
}

/** La punta de una referencia, por su nombre COMPLETO; null si no existe o no se puede saber. `show-ref --verify` no busca nombres parecidos: con `rev-parse`, sin la rama, una tag del mismo nombre la suplantaba. */
export function puntaConGit(ref, { cwd = process.cwd() } = {}) {
  try { return execFileSync("git", ["show-ref", "--verify", "--hash", ref], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim(); } catch { return null; }
}

/** ¿Está en main? Con git, en el checkout del workflow (hace falta `fetch-depth: 0`). Cualquier fallo es «no». */
export function enMainConGit(commit, { cwd = process.cwd(), ref = "refs/remotes/origin/main" } = {}) {
  if (!SHA.test(commit ?? "")) return false;
  const punta = puntaConGit(ref, { cwd });
  if (!punta) return false;
  try { execFileSync("git", ["merge-base", "--is-ancestor", commit, punta], { cwd, stdio: "ignore", timeout: 60_000 }); return true; } catch { return false; }
}

/**
 * El paso del workflow entero: cablea las VARIABLES DE ENTORNO (nunca pegadas en un `run:`, serían código del shell) y git sobre la carpeta de lo que se va a publicar.
 * La clave y la hora no salen del entorno: la clave es la fijada arriba. `opciones` es solo para probarlo.
 */
export function pasoDelWorkflow(e, { cwd = process.cwd(), ref = "refs/remotes/origin/main",refPublicada = "refs/remotes/origin/produccion", clave, ahora } = {}) {
  return verificarPromocion({ commit: e.PROMOVER_COMMIT, contenido: e.PROMOVER_CONTENIDO, afirmacion: e.PROMOVER_AFIRMACION, firma: e.PROMOVER_FIRMA, proyecto: e.PROMOVER_PROYECTO, repo: e.GITHUB_REPOSITORY,
    enMain: (c) => enMainConGit(c, { cwd, ref }), cabeza: () => cabezaConGit({ cwd }), publicado: () => puntaConGit(refPublicada, { cwd }), clave, ahora });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const r = pasoDelWorkflow(process.env);
  if (!r.ok) { console.error(`NO se publica: ${r.motivo}`); process.exit(1); }
  console.log(`firma de promoción verificada: se publica ${process.env.PROMOVER_COMMIT}`);
}
