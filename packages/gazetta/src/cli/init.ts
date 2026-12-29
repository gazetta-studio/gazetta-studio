/**
 * `gazetta init`. Imports only what scaffolding needs: it runs before the
 * new site has dependencies, and loading the other commands' module graph
 * (jsdom, axe-core, sharp, the admin API) made it take over a minute on a
 * busy machine (#1550).
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { REQUIRED_NODE_RANGE } from '../node-floor.js'
import { STATE_ROOT } from '../state-folders.js'
import { claudeImportApplies, readAgentsSection, withAgentsSection, withClaudeImport } from './agents-section.js'
import { parseArgs } from './args.js'
import { c } from './colors.js'
import { findOwnPackageJson } from './own-package.js'

/** Runs `gazetta init` with the arguments after the command name. */
export async function runInitCommand(args: readonly string[]): Promise<void> {
  const parsed = parseArgs([...args])
  if (parsed.host !== undefined) {
    console.error(`\n  ${c.red('Error:')} --host only applies to dev, admin and serve\n`)
    process.exit(1)
  }
  await runInit(parsed.positional[0] ?? '.', { install: !parsed.noInstall })
}

async function runInit(dir: string, opts: { install?: boolean } = {}) {
  const { writeFile, mkdir } = await import('node:fs/promises')
  const target = resolve(dir)

  if (existsSync(join(target, 'sites')) || existsSync(join(target, 'site.config.ts'))) {
    console.error(`\n  Error: project already exists in ${target}\n`)
    process.exit(1)
  }

  const name = target.split('/').pop() ?? 'my-site'

  // A new site depends on a caret range of the CLI's own version, not '*':
  // npm's caret on 0.x allows only patch updates, so a breaking minor never
  // arrives unchosen while fixes still do. A prerelease CLI pins the site to
  // the prerelease itself.
  const ownPackageJson = findOwnPackageJson()
  if (!ownPackageJson) {
    console.error(`\n  Error: could not locate gazetta's own package.json to determine the dependency range\n`)
    process.exit(1)
  }
  const cliVersion = (JSON.parse(readFileSync(ownPackageJson, 'utf-8')) as { version: string }).version
  const gazettaRange = cliVersion.includes('-') ? cliVersion : `^${cliVersion}`

  const files: Record<string, string> = {
    // First write: if init is interrupted, later state is still ignored.
    '.gitignore': `node_modules/\ndist/\n.env\n.env.local\n**/${STATE_ROOT}/\n\n# Publish output under any target dir: rendered HTML, the publish-time\n# site manifest, and transient per-item sidecars (#1181). The editable\n# sources (page.json, fragment.json, an author's robots.txt) stay tracked.\n**/targets/**/.[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].hash\n**/targets/**/.[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].hash.*\n**/targets/**/.pub-*\n**/targets/**/index.html\n**/targets/**/index.*.html\n**/targets/**/404.html\n**/targets/**/site.json\n**/targets/*/index/\n`,

    'sites/main/site.config.ts': `import { defineSite, filesystemStorage } from 'gazetta'

export default defineSite({
  name: '${name}',
  version: '1.0.0',
  systemPages: ['404'],
  targets: {
    local: {
      storage: filesystemStorage(),
      // The editing target keeps history, so its storage must be private.
      publicStorage: false,
      // environment: 'local' (default); editable: true (default for a
      // private local target); filesystemStorage() defaults path to ./targets/local
    },
    staging: {
      storage: filesystemStorage({ path: './dist/staging' }),
      // Served by \`gazetta serve\`, which never serves \`.gazetta/\`, so history stays private.
      publicStorage: false,
      environment: 'staging',
    },
  },
})
`,

    'templates/page-layout/index.ts': `import { z } from 'zod'
import { html, type TemplateFunction } from 'gazetta'

export const schema = z.object({
  title: z.string().describe('Page title'),
  description: z.string().optional().describe('Page description'),
})

type Content = z.infer<typeof schema>

const template: TemplateFunction<Content> = ({ content, children = [] }) => ({
  html: html\`<main>\${children}</main>\`,
  css: \`main { max-width: 800px; margin: 0 auto; padding: 2rem; font-family: system-ui, sans-serif; }
\${children.map(c => c.css).join('\\n')}\`,
  js: children.map(c => c.js).filter(Boolean).join('\\n'),
  head: html\`<title>\${content?.title ?? ''}</title>
\${content?.description ? html\`<meta name="description" content="\${content.description}">\` : ''}
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>⚡</text></svg>">\`,
})

export default template
`,

    'templates/hero/index.ts': `import { z } from 'zod'
import { html, type TemplateFunction } from 'gazetta'
import { embeddedAsset, type Content } from 'gazetta/schema'

export const schema = z.object({
  title: z.string().describe('Page title'),
  subtitle: z.string().optional().describe('Subtitle text'),
  image: embeddedAsset({ accept: ['image'] }).optional().describe('Hero image'),
})

type Resolved = Content<z.infer<typeof schema>>

const template: TemplateFunction<Resolved> = ({ content }) => {
  const image = content?.image
  const img = image
    ? html\`
  <img src="\${image.url}"\${image.srcset ? html\` srcset="\${image.srcset}"\` : ''} alt="\${image.alt}"\${image.width ? html\` width="\${image.width}"\` : ''}\${image.height ? html\` height="\${image.height}"\` : ''}>\`
    : ''
  return {
    html: html\`<section class="hero">\${img}
  <h1>\${content?.title ?? ''}</h1>
  <p>\${content?.subtitle ?? ''}</p>
</section>\`,
    css: \`.hero { text-align: center; padding: 4rem 0; }
.hero img { display: block; max-width: 100%; height: auto; margin: 0 auto 1.5rem; border-radius: 8px; }
.hero h1 { font-size: 2.5rem; margin-bottom: 0.5rem; }
.hero p { color: #666; font-size: 1.25rem; }\`,
    js: '',
  }
}

export default template
`,

    'templates/text-block/index.ts': `import { z } from 'zod'
import { format, html, raw, type TemplateFunction } from 'gazetta'

export const schema = z.object({
  body: z.string().meta(format.richtext()).describe('Text content'),
})

type Content = z.infer<typeof schema>

const template: TemplateFunction<Content> = ({ content }) => ({
  html: html\`<div class="text-block">\${raw(content?.body)}</div>\`,
  css: \`.text-block { line-height: 1.6; margin: 2rem 0; }\`,
  js: '',
})

export default template
`,

    'templates/nav/index.ts': `import { z } from 'zod'
import { html, type TemplateFunction } from 'gazetta'

export const schema = z.object({
  brand: z.string().describe('Site name'),
  links: z.array(z.object({
    label: z.string(),
    href: z.string(),
  })).describe('Navigation links'),
})

type Content = z.infer<typeof schema>

const template: TemplateFunction<Content> = ({ content }) => {
  const links = content?.links ?? []
  return {
    html: html\`<nav class="nav">
  <a class="nav-brand" href="/">\${content?.brand ?? ''}</a>
  <div class="nav-links">\${links.map(l => html\`<a href="\${l.href}">\${l.label}</a>\`)}</div>
</nav>\`,
    css: \`.nav { display: flex; align-items: center; justify-content: space-between; padding: 1rem 2rem; border-bottom: 1px solid #eee; }
.nav-brand { font-weight: 700; font-size: 1.125rem; text-decoration: none; color: #1a1a1a; }
.nav-links { display: flex; gap: 1.5rem; }
.nav-links a { text-decoration: none; color: #555; font-size: 0.875rem; }
.nav-links a:hover { color: #1a1a1a; }\`,
    js: '',
  }
}

export default template
`,

    'sites/main/targets/local/fragments/header/fragment.json':
      JSON.stringify(
        {
          template: 'nav',
          content: { brand: name, links: [{ label: 'Home', href: '/' }] },
        },
        null,
        2,
      ) + '\n',

    'sites/main/targets/local/pages/home/page.json':
      JSON.stringify(
        {
          template: 'page-layout',
          content: { title: name, description: 'A site built with Gazetta' },
          components: [
            '@header',
            {
              name: 'hero',
              template: 'hero',
              content: { title: `Welcome to ${name}`, subtitle: 'A site built with Gazetta' },
            },
            {
              name: 'intro',
              template: 'text-block',
              content: {
                body: '<p>Run <code>npx gazetta dev</code> and open /admin to edit this content.</p>',
              },
            },
          ],
        },
        null,
        2,
      ) + '\n',

    'sites/main/targets/local/pages/404/page.json':
      JSON.stringify(
        {
          template: 'page-layout',
          content: { title: 'Page Not Found', description: "The page you're looking for doesn't exist." },
        },
        null,
        2,
      ) + '\n',

    'admin/.gitkeep': '',

    'package.json':
      JSON.stringify(
        {
          name,
          private: true,
          type: 'module',
          engines: { node: REQUIRED_NODE_RANGE },
          scripts: { dev: 'gazetta dev' },
          dependencies: { gazetta: gazettaRange, react: '^19.0.0', 'react-dom': '^19.0.0', zod: '^4.0.0' },
        },
        null,
        2,
      ) + '\n',
  }

  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(target, path)
    await mkdir(join(fullPath, '..'), { recursive: true })
    await writeFile(fullPath, content)
  }

  // Agents install the skill themselves from the package (design-agent-access.md Q34).
  const agentsPath = join(target, 'AGENTS.md')
  const agentsContent = withAgentsSection(
    existsSync(agentsPath) ? readFileSync(agentsPath, 'utf-8') : undefined,
    readAgentsSection(dirname(ownPackageJson)),
  )
  if (agentsContent !== undefined) await writeFile(agentsPath, agentsContent)
  const claudePath = join(target, 'CLAUDE.md')
  const claudeContent = claudeImportApplies(claudePath, agentsPath)
    ? withClaudeImport(readFileSync(claudePath, 'utf-8'))
    : undefined
  if (claudeContent !== undefined) await writeFile(claudePath, claudeContent)

  const { intro, outro, note, spinner } = await import('@clack/prompts')
  intro(c.bgGreen(c.bold(' gazetta ')))

  note(
    `${c.bold('templates/')}          ${c.dim('4 templates (hero, nav, page-layout, text-block)')}\n` +
      `${c.bold('admin/')}              ${c.dim('custom editors and fields')}\n` +
      `${c.bold('sites/main/')}         ${c.dim('the site')}\n` +
      `  ${c.dim('site.config.ts')}    ${c.dim('site config + local target')}\n` +
      `  ${c.dim('targets/local/')}    ${c.dim('content served by gazetta dev')}\n` +
      `    ${c.dim('pages/home/')}       ${c.dim('home page with hero + intro')}\n` +
      `    ${c.dim('pages/404/')}        ${c.dim('error page')}\n` +
      `    ${c.dim('fragments/header/')} ${c.dim('shared header nav')}\n` +
      `${c.bold('AGENTS.md')}           ${c.dim('instructions for coding agents')}\n` +
      `${c.bold('package.json')}`,
    `Created ${c.green(name)}/`,
  )

  const cdStep = dir !== '.' ? `cd ${dir} && ` : ''
  // --no-install: the person installs with their own package manager, or
  // offline later; init doesn't run npm at all.
  if (opts.install === false) {
    outro(`Done! Install the dependencies, then run the site: ${c.cyan(`${cdStep}npm install && npx gazetta dev`)}`)
    return
  }

  // Run npm install
  const s = spinner()
  s.start('Installing dependencies')
  try {
    const { execSync } = await import('node:child_process')
    execSync('npm install', { cwd: target, stdio: 'pipe' })
    s.stop('Dependencies installed')
  } catch (err) {
    // #1300: a failed install used to print "Done!" and exit 0, so a
    // newcomer (or the Stage 1 tutorial's CI check) ran `gazetta dev` in a
    // site with no dependencies. The files init wrote stay in place; show
    // npm's own error, say how to finish, and exit non-zero.
    s.stop('npm install failed')
    const e = err as { stdout?: unknown; stderr?: unknown }
    const npmOutput = [e.stdout, e.stderr]
      .filter(Boolean)
      .map(out => String(out).trim())
      .filter(Boolean)
      .join('\n')
    if (npmOutput) console.error(npmOutput)
    const retryStep = dir !== '.' ? `cd ${dir} && ` : ''
    outro(`Setup is incomplete. Finish it yourself: ${c.cyan(`${retryStep}npm install`)}`)
    process.exit(1)
  }

  outro(`Done! Run: ${c.cyan(`${cdStep}npx gazetta dev`)}`)
}
