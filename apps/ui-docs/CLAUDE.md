# @saastro/ui-docs

Showcase + servidor del registry en **ui.saastro.io**. Astro estático (sin
adapter), desplegado como **Worker de Cloudflare de static assets** (ya NO es
Pages) vía `.github/workflows/deploy-ui-docs.yml` + `wrangler.jsonc`.

## Arquitectura (Registry v2, ago-2026)

```
packages/ui-registry/registry.json      ← ÚNICA fuente de verdad (items, meta, docs)
    ├─→ src/lib/catalog.ts              ← catálogo DERIVADO (import directo del JSON)
    ├─→ shadcn build --output public/r  ← lo corre el build de ui-registry (turbo ordena
    │                                     por la dep workspace); public/r está GITIGNORADO
    ├─→ src/pages/preview/[name].astro  ← preview aislado sin chrome (iframe + capturas)
    └─→ scripts/capture.mts             ← PNG light/dark COMMITEADOS en public/previews/
```

- `src/demos/<name>.ts` — demo props por bloque (serializables). Los 3 bloques
  interactivos + button-pro tienen wrapper `.preview.astro` con **import
  literal** + `client:load` (la hidratación no admite componentes dinámicos de
  glob — el compiler no emite `client:component-path`).
- Galería `/blocks` y `/ui`: tarjetas con PNG dual-theme (`dark:hidden` /
  `hidden dark:block`) — cero islands.
- Detalle `/blocks/[name]`: iframe vivo de `/preview/<name>` en md+ (altura
  `meta.iframeHeight`, toggle de anchos) + PNG en móvil + código shiki
  (`<Code>` de astro/components, temas github-light/dark).
- **No hay `src/components/ui/`**. Los ficheros del registry importan con rutas
  de consumidor (`@/components/ui/button`) y aquí resuelven al PROPIO registry
  (`packages/ui-registry/registry/default/ui/`): alias `^@/components/ui/`
  antes de `@` en `astro.config.mjs` (array, el orden manda), el mismo path en
  `tsconfig.json` y en el `ALIAS` de `scripts/previews-caducadas.mjs` (gana la
  primera coincidencia). Lo que se muestra es lo que instala un consumidor. Las
  43 copias locales se quitaron el 30-sep (medido con un plugin `load(id)` en el build).

## Comandos

```bash
pnpm dev                  # dev server (puerto 4911)
pnpm build                # turbo construye ui-registry ANTES (dep workspace)
pnpm capture              # captura lo que falta y lo CADUCADO → public/previews/ (COMMITEAR
                          # los PNG y public/previews/fuentes.json)
pnpm capture --force --only=<name>   # forzar uno
node scripts/check-previews.mjs      # gate de CI: 2 PNG por item Y al día con su fuente
```

Puppeteer: pnpm 10 bloquea su postinstall — una vez por máquina:
`pnpm exec puppeteer browsers install chrome-headless-shell` (lo usan `capture`
y `comprobar:previews`, los dos con `headless: 'shell'`).

## Al tocar un bloque

1. Editar en `packages/ui-registry/registry/default/blocks/`.
2. Si cambian props → actualizar `src/demos/<name>.ts` y el `docs` del item.
3. `pnpm build && pnpm capture` y commitear los PNG **con `public/previews/fuentes.json`**.
   El gate compara el sha256 de la fuente de cada item (sus ficheros, sus demos y lo
   local que importan, transitivamente) con el apuntado ahí al capturar: tocar un
   bloque o un primitivo sin recapturar deja CI en rojo. `capture` se niega si
   `dist/` es más viejo que la fuente.

## Deploy

**Mergear en `main` no publica.** Solo publica una **promoción firmada**:
`flujo promover saastro-ui --pedir`, JC firma con su passkey y la office despacha
`deploy-ui-docs.yml` (`commit`, `contenido`, `afirmacion`, `firma`), que despliega
el Worker `saastro-ui`. `scripts/verificar-promocion.mjs` comprueba la firma
antes de instalar y desplegar.

**Nunca «Re-run»** de una ejecución anterior. Las que se lanzaron por push, antes
del corte, corren el workflow de entonces: **publicarían código viejo sin firma**.
Excepción conocida mientras GitHub permita relanzarlas; solo la frena esta nota.

### Emergencia sin firma (solo por orden de JC)

Volver a una versión anterior, desde `apps/ui-docs` (ensayado el 1-dic; los ids
salen de los deployments del Worker en Cloudflare):
`pnpm exec wrangler-env office -- wrangler rollback <id de versión> --name saastro-ui`.
Después, comprobar el `gitSha` en `health.json`.

Publicar un commit de `main`, en una copia limpia de ese commit y con
`GH_PACKAGES_TOKEN` en el entorno:

1. `pnpm install --frozen-lockfile`
2. `pnpm run build --force` **en la raíz**: el build solo de `apps/ui-docs` no
   genera el registry (`dist/r/`), y sin `--force` la caché de turbo podría no
   restaurarlo.
3. `pnpm --dir apps/ui-docs run deploy`, que se niega sin `dist/r/registry.json`.

Antes de volver a promover, corregir o revertir en `main` lo que falló: la
promoción publica la punta de `main`.

Lo que sirve producción lo dice
`ui.saastro.io/health.json` (`gitSha`, `gitDirty`), que escribe el build; por eso
turbo no cachea el build del sitio. Tests: `pnpm run promover:check`.
