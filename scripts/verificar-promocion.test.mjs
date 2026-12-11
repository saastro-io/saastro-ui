// pnpm run promover:check
//
// El portero de la promoción firmada. Cada condición se rompe sola y exige su
// motivo; y el paso de verificar se ejecuta TAL COMO está en el workflow.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { pasoDelWorkflow } from './verificar-promocion.mjs'

const sha256 = (b) => createHash('sha256').update(b).digest()
// El reloj de verdad, nunca una fecha escrita: el CLI que corre el paso del
// workflow no admite inyectar la hora, y con una fija la firma de prueba caduca.
const AHORA = Date.now()
const REPO = 'saastro-io/saastro-ui'

const par = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const clave = {
  rpId: 'firma.saastro.io',
  origin: 'https://firma.saastro.io',
  credenciales: [
    {
      credentialId: 'credDePrueba',
      publicKeySpki: par.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    },
  ],
}

/** Un repo con dos commits: `viejo` y `punta` (main, produccion y checkout). */
function repoDePrueba() {
  const dir = mkdtempSync(join(tmpdir(), 'promover-'))
  const git = (...a) =>
    execFileSync('git', ['-C', dir, ...a], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  git('init', '-q')
  const commit = (m) => {
    const yo = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
    git(...yo, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', m)
    return git('rev-parse', 'HEAD')
  }
  const viejo = commit('viejo')
  const punta = commit('punta')
  git('update-ref', 'refs/remotes/origin/main', punta)
  git('update-ref', 'refs/remotes/origin/produccion', punta)
  return { dir, git, viejo, punta }
}

/** Las variables que pondría el workflow, firmadas con la clave de prueba. */
function firmar(commit, cambios = {}) {
  const { contenido = {}, detalle = {}, cliente = {}, banderas = 0x05 } = cambios
  const privada = cambios.privada ?? par.privateKey
  const texto = JSON.stringify({
    v: 1,
    tipo: 'promover',
    entorno: 'produccion',
    repo: REPO,
    detalle: { proyecto: 'saastro-ui', de: 'a'.repeat(40), a: commit, resumen: 'x', ...detalle },
    nonce: 'n',
    pedida: new Date(AHORA - 60_000).toISOString(),
    caduca: new Date(AHORA + 3_600_000).toISOString(),
    ...contenido,
  })
  const datos = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      origin: clave.origin,
      challenge: sha256(Buffer.from(texto, 'utf8')).toString('base64url'),
      ...cliente,
    }),
  )
  const auth = Buffer.concat([sha256(Buffer.from(clave.rpId)), Buffer.from([banderas, 0, 0, 0, 0])])
  return {
    PROMOVER_COMMIT: commit,
    PROMOVER_CONTENIDO: texto,
    PROMOVER_AFIRMACION: JSON.stringify({
      credentialId: 'credDePrueba',
      authenticatorData: auth.toString('base64url'),
      clientDataJSON: datos.toString('base64url'),
      signature: sign('sha256', Buffer.concat([auth, sha256(datos)]), privada).toString(
        'base64url',
      ),
    }),
    PROMOVER_FIRMA: sha256(Buffer.from(texto, 'utf8')).toString('hex'),
    PROMOVER_PROYECTO: 'saastro-ui',
    GITHUB_REPOSITORY: REPO,
  }
}

const repo = repoDePrueba()
after(() => rmSync(repo.dir, { recursive: true, force: true }))
const mirar = (e, opciones = {}) =>
  pasoDelWorkflow(e, { cwd: repo.dir, clave, ahora: AHORA, ...opciones })

test('lo firmado para la punta de main pasa', () => {
  assert.deepEqual(mirar(firmar(repo.punta)), { ok: true })
})

const otra = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
const horas = (h) => new Date(AHORA + h * 3_600_000).toISOString()
const buena = (cambios) => () => firmar(repo.punta, cambios)
const pisando = (v) => () => ({ ...firmar(repo.punta), ...v })

const RECHAZOS = [
  ['sin afirmación', pisando({ PROMOVER_AFIRMACION: '' }), /sin afirmación/],
  ['commit sin 40 hex', pisando({ PROMOVER_COMMIT: 'main' }), /40 caracteres/],
  ['sin contenido', pisando({ PROMOVER_CONTENIDO: '' }), /sin contenido/],
  ['otro id de firma', pisando({ PROMOVER_FIRMA: '0'.repeat(64) }), /no es el SHA-256/],
  ['otro tipo', buena({ contenido: { tipo: 'merge' } }), /no «promover»/],
  ['otro entorno', buena({ contenido: { entorno: 'pruebas' } }), /no es de producción/],
  ['otro repo', buena({ contenido: { repo: 'saastro-io/otro' } }), /otro repo/],
  ['otro proyecto', buena({ detalle: { proyecto: 'saastro-hub' } }), /para el proyecto/],
  ['commit cambiado', () => ({ ...firmar(repo.viejo), PROMOVER_COMMIT: repo.punta }), /no firmó/],
  ['caducada', buena({ contenido: { pedida: horas(-2), caduca: horas(-1) } }), /ha caducado/],
  ['vida de más de 24 h', buena({ contenido: { caduca: horas(48) } }), /vida de la firma/],
  ['otra clave', buena({ privada: otra }), /no verifica/],
  ['no es de firmar', buena({ cliente: { type: 'webauthn.create' } }), /webauthn\.get/],
  ['desde un iframe', buena({ cliente: { crossOrigin: true } }), /iframe/],
  ['otro origen', buena({ cliente: { origin: 'https://otro.example' } }), /es de otro origen$/],
  ['otro contenido', buena({ cliente: { challenge: 'AAAA' } }), /no es este contenido/],
  ['sin presencia', buena({ banderas: 0x04 }), /bandera UP/],
  ['sin verificación de usuario', buena({ banderas: 0x01 }), /bandera UV/],
]
for (const [nombre, entradas, motivo] of RECHAZOS) {
  test(`se rechaza: ${nombre}`, () => {
    const r = mirar(entradas())
    assert.equal(r.ok, false)
    assert.match(r.motivo, motivo)
  })
}

test('se rechaza: un commit que no está en main', () => {
  repo.git('update-ref', 'refs/remotes/origin/atrasada', repo.viejo)
  const ref = 'refs/remotes/origin/atrasada'
  assert.match(mirar(firmar(repo.punta), { ref }).motivo, /no está en main/)
})

test('se rechaza: lo descargado no es el commit firmado', () => {
  assert.match(mirar(firmar(repo.viejo)).motivo, /no es el commit firmado/)
})

test('se rechaza: produccion en otro commit, o sin esa rama', () => {
  repo.git('update-ref', 'refs/remotes/origin/atrasada', repo.viejo)
  for (const refPublicada of ['refs/remotes/origin/atrasada', 'refs/remotes/origin/no-existe']) {
    assert.match(mirar(firmar(repo.punta), { refPublicada }).motivo, /produccion/)
  }
})

test('la clave fijada en el repo no admite la de prueba', () => {
  const r = pasoDelWorkflow(firmar(repo.punta), { cwd: repo.dir, ahora: AHORA })
  assert.match(r.motivo, /credencial no es la fijada/)
})

// ── El workflow ────────────────────────────────────────────────────────────
const yml = readFileSync('.github/workflows/deploy-ui-docs.yml', 'utf8')
const VERIFICADOR = '- name: Verificador de la firma (de main)'
const VERIFICA = '- name: La promoción la firmó JC para este commit'

/** El bloque `run: |` del paso de verificar, tal como está escrito. */
function pasoDeVerificar() {
  const desde = yml.indexOf(VERIFICA)
  assert.notEqual(desde, -1)
  const lineas = yml.slice(yml.indexOf('run: |\n', desde) + 'run: |\n'.length).split('\n')
  const fin = lineas.findIndex((l) => l.trim() !== '' && !l.startsWith(' '.repeat(10)))
  return lineas
    .slice(0, fin)
    .map((l) => l.slice(10))
    .join('\n')
}

function ponerVerificador() {
  mkdirSync(join(repo.dir, '.verificador/scripts'), { recursive: true })
  cpSync(
    'scripts/verificar-promocion.mjs',
    join(repo.dir, '.verificador/scripts/verificar-promocion.mjs'),
  )
}

/** Lo ejecuta en un checkout con `.verificador/`, con el bash de Actions. */
function correrPaso(env) {
  ponerVerificador()
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', pasoDeVerificar()], {
    cwd: repo.dir,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  })
}

test('workflow: se verifica antes de instalar, construir y desplegar', () => {
  const donde = [
    VERIFICADOR,
    VERIFICA,
    'pnpm/action-setup@',
    '- name: Install dependencies',
    '- run: pnpm run build',
    '- name: Deploy to Cloudflare Workers',
    '- name: Smoke — el borde sirve el commit construido',
  ].map((n) => yml.indexOf(n))
  assert.ok(
    donde.every((d) => d !== -1),
    String(donde),
  )
  assert.deepEqual(
    donde,
    [...donde].sort((a, b) => a - b),
  )
})

// El orden de arriba mira pasos con nombre: un paso suelto colado delante no lo vería.
test('workflow: nada corre antes de verificar salvo los dos checkouts', () => {
  const pasos = yml
    .slice(yml.indexOf('\n    steps:\n'))
    .split(/^ {6}- /m)
    .slice(1)
  assert.match(pasos[0], /^uses: actions\/checkout@/)
  assert.match(pasos[1], /^name: Verificador de la firma \(de main\)\n {8}uses: actions\/checkout@/)
  assert.match(pasos[2], /^name: La promoción la firmó JC para este commit\n/)
  for (const p of pasos.slice(0, 2)) assert.doesNotMatch(p, /^ {8}run:/m)
})

// El paso se prueba con `bash -eo pipefail`: otro shell se tragaría su fallo.
test('workflow: nadie cambia el shell', () => {
  assert.doesNotMatch(yml, /^ *(- )?(shell|defaults):/m)
})

// El corte: mergear no publica; el único disparador es el despacho firmado.
test('workflow: solo se dispara con un despacho de cuatro entradas obligatorias', () => {
  const on = yml.slice(yml.indexOf('\non:\n') + 1, yml.indexOf('\nconcurrency:\n'))
  assert.deepEqual(on.match(/^ {2}\w+:/gm), ['  workflow_dispatch:'])
  assert.deepEqual(on.match(/^ {6}\w+:/gm), [
    '      commit:',
    '      contenido:',
    '      afirmacion:',
    '      firma:',
  ])
  assert.equal(on.match(/^ {8}required: true$/gm)?.length, 4)
})

// Un `if: always()` al desplegar seguiría adelante tras una firma rechazada.
test('workflow: ningún paso lleva condición ni tolera su fallo', () => {
  assert.doesNotMatch(yml, /^ {6,}(- )?(if|continue-on-error):/m)
  assert.doesNotMatch(yml, /continue-on-error/)
})

// El token de Cloudflare vive en el environment `production` (solo main): sin
// esta línea el job no lo recibe de allí y volvería a depender del secreto de repo.
test('workflow: el job de deploy usa el environment production', () => {
  const job = yml.slice(yml.indexOf('\njobs:\n'))
  assert.equal(job.match(/^ {4}environment: production$/gm)?.length, 1)
})

test('workflow: publica inputs.commit, sin atajo a github.sha', () => {
  assert.match(yml, /ref: \$\{\{ inputs\.commit \}\}\n {10}fetch-depth: 0/)
  assert.match(yml, /ref: \$\{\{ github\.sha \}\}\n {10}path: \.verificador/)
  assert.match(yml, /COMMIT_ESPERADO: \$\{\{ inputs\.commit \}\}/)
  assert.doesNotMatch(yml, /\|\| github\.sha/)
  assert.match(yml, /PROMOVER_PROYECTO: saastro-ui\n/)
})

test('workflow: solo deploy-ui-docs.yml publica', () => {
  // También el script `deploy` del sitio, llamado como sea desde pnpm, npm o turbo.
  const publica =
    /wrangler-action@|wrangler(@[\d.]+)? (versions )?(deploy|upload|rollback)\b|\b(pnpm|npm|turbo)\b[^\n]*\bdeploy\b/
  const con = readdirSync('.github/workflows').filter((f) =>
    readFileSync(join('.github/workflows', f), 'utf8')
      .split('\n')
      .some((l) => !l.trim().startsWith('#') && !l.includes('--dry-run') && publica.test(l)),
  )
  assert.deepEqual(con, ['deploy-ui-docs.yml'])
})

test('workflow: sin ninguna entrada no se publica', () => {
  const r = correrPaso({})
  assert.equal(r.status, 1)
  assert.match(r.stderr, /sin afirmación/)
})

test('workflow: un solo job, solo desde main, y sin cancelar uno en marcha', () => {
  const jobs = yml.slice(yml.indexOf('\njobs:\n') + '\njobs:\n'.length)
  assert.deepEqual(jobs.match(/^ {2}[\w-]+:$/gm), ['  deploy:'])
  assert.match(jobs, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m)
  assert.match(yml, /cancel-in-progress: false/)
})

test('workflow: el nombre de la ejecución lleva el id de la firma', () => {
  assert.ok(yml.includes("run-name: ${{ inputs.firma && format('promover {0}', inputs.firma) ||"))
})

test('workflow: ninguna acción va por tag', () => {
  const usos = [...yml.matchAll(/uses: [^@\s]+@(\S+)/g)]
  assert.ok(usos.length >= 5)
  for (const [, ref] of usos) assert.match(ref, /^[0-9a-f]{40}$/)
})

test('workflow: ninguna entrada se pega dentro de un run', () => {
  const con = yml.split('\n').filter((l) => /\$\{\{ inputs\.(commit|contenido|afirmacion|firma)/.test(l))
  assert.ok(con.length > 0)
  for (const l of con) assert.match(l, /^(run-name:| +(ref|[A-Z_]+):) /, l)
})

test('workflow: la punta con una firma ajena la rechaza el verificador', () => {
  const r = correrPaso(firmar(repo.punta))
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /credencial no es la fijada/)
})

test('workflow: commit sin firma no se publica', () => {
  const r = correrPaso({
    ...firmar(repo.punta),
    PROMOVER_CONTENIDO: '',
    PROMOVER_AFIRMACION: '',
    PROMOVER_FIRMA: '',
  })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /sin afirmación/)
})

// git resuelve `refs/tags/origin/main` ANTES que la rama remota, y el checkout
// con `fetch-depth: 0` trae las tags: sin el nombre completo, una tag suplanta
// a main.
test('una tag «origin/main» no mete en main un commit de fuera', (t) => {
  const yo = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
  repo.git(...yo, 'commit', '-q', '--allow-empty', '-m', 'fuera')
  const fuera = repo.git('rev-parse', 'HEAD')
  repo.git('tag', 'origin/main', fuera)
  t.after(() => {
    repo.git('tag', '-d', 'origin/main')
    repo.git('reset', '-q', '--hard', repo.punta)
  })
  assert.match(mirar(firmar(fuera)).motivo, /no está en main/)
})

// El nombre completo no basta: sin la rama, `rev-parse` y `merge-base` aceptan
// `refs/tags/refs/remotes/origin/…`.
function sinLaRama(t, nombre, destino) {
  const ref = `refs/remotes/origin/${nombre}`
  repo.git('update-ref', '-d', ref)
  repo.git('tag', ref, destino)
  t.after(() => {
    repo.git('tag', '-d', ref)
    repo.git('update-ref', ref, repo.punta)
  })
}

test('sin la rama produccion, una tag con su nombre completo no la suplanta', (t) => {
  sinLaRama(t, 'produccion', repo.punta)
  assert.match(mirar(firmar(repo.punta)).motivo ?? 'aceptado', /produccion/)
})

test('sin la rama main, una tag con su nombre completo no la suplanta', (t) => {
  sinLaRama(t, 'main', repo.punta)
  assert.match(mirar(firmar(repo.punta)).motivo ?? 'aceptado', /no está en main/)
})

test('workflow: tras verificar se borra .verificador, que ensuciaría el árbol', () => {
  assert.match(pasoDeVerificar(), /verificar-promocion\.mjs\nrm -rf \.verificador/)
  // El control: el mismo comando que usa `arbolSucio` lo ve mientras está.
  const sucio = () => repo.git('status', '--porcelain', '--', '.', ':(exclude).npmrc')
  ponerVerificador()
  assert.notEqual(sucio(), '')
  rmSync(join(repo.dir, '.verificador'), { recursive: true })
  assert.equal(sucio(), '')
})

// ── health.json ────────────────────────────────────────────────────────────
const HEALTH = join(process.cwd(), 'apps/ui-docs/scripts/health.mjs')

test('health.json dice el commit del checkout y si el árbol está sucio', (t) => {
  const r = repoDePrueba()
  t.after(() => rmSync(r.dir, { recursive: true, force: true }))
  mkdirSync(join(r.dir, 'dist'))
  writeFileSync(join(r.dir, '.gitignore'), 'dist/\n')
  r.git('add', '.gitignore')
  r.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'ignora dist')
  r.git('checkout', '-q', r.punta)
  writeFileSync(join(r.dir, '.git/info/exclude'), 'dist/\n')
  const leer = () => {
    execFileSync(process.execPath, [HEALTH], {
      cwd: r.dir,
      env: { PATH: process.env.PATH, GITHUB_SHA: r.viejo },
      stdio: 'ignore',
    })
    return JSON.parse(readFileSync(join(r.dir, 'dist/health.json'), 'utf8'))
  }
  assert.deepEqual(leer(), { gitSha: r.punta, gitDirty: false })
  writeFileSync(join(r.dir, 'suelto'), 'x')
  assert.deepEqual(leer(), { gitSha: r.punta, gitDirty: true })
})

test('turbo no cachea el build del sitio: devolvería el health.json de otro commit', () => {
  const turbo = JSON.parse(readFileSync('turbo.json', 'utf8'))
  assert.equal(turbo.tasks['@saastro/ui-docs#build'].cache, false)
  const pkg = JSON.parse(readFileSync('apps/ui-docs/package.json', 'utf8'))
  assert.equal(pkg.scripts.build, 'astro build && node scripts/health.mjs')
})

test('el deploy de emergencia se niega sin el registry construido', () => {
  const pkg = JSON.parse(readFileSync('apps/ui-docs/package.json', 'utf8'))
  assert.match(pkg.scripts.deploy, /^test -f dist\/r\/registry\.json && /)
})
