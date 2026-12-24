# midu16.github.io — Tech Openness Hub

Personal technical blog of Mihai Idu: TelCo Cloud infrastructure, OpenShift, air-gapped
deployments, and cloud-native security. Live at <https://midu16.github.io>.

Built on the [AstroWind](https://github.com/arthelokyo/astrowind) template —
**Astro v7 + Tailwind CSS v4 + TypeScript**, deployed to GitHub Pages via GitHub Actions.

## Content model

- Blog posts live in `src/data/post/*.md` (Markdown or MDX).
- Frontmatter: `publishDate`, `title`, `excerpt`, `category`, `tags`, `author`
  (see `.agents/skills/add-blog-post.md` for the full recipe).
- Post URLs are `/<slug>`; category pages `/category/<name>`, tag pages `/tag/<name>`.
- Legacy Jekyll URLs (`/:categories/:year/:month/:day/:slug.html`) are preserved as
  static redirect stubs under `public/`.

## Commands

| Command           | Purpose                         |
| ----------------- | ------------------------------- |
| `npm run dev`     | Dev server at `localhost:4321`  |
| `npm run build`   | Production build to `./dist/`   |
| `npm run preview` | Preview the production build    |
| `npm run check`   | astro check + ESLint + Prettier |
| `npm run fix`     | Auto-fix lint / formatting      |

Node.js ≥ 22.22.3 (see `.nvmrc`).

## Structure

```
src/
  config.yaml          # Site metadata, blog settings, theme (loaded via astrowind:config)
  navigation.ts        # Header / footer navigation
  data/post/           # Blog posts
  pages/               # Routes: /, /about, /blog, /category, /tag, /rss.xml
  components/          # AstroWind widgets and UI primitives
public/
  assets/              # Post images, binaries and config files (served as-is)
  <old-jekyll-paths>/  # Redirect stubs for pre-migration URLs
```

## Deployment

Pushing to `main` triggers `.github/workflows/deploy.yml`: `npm ci` → `npm run build`
→ artifact upload → GitHub Pages deploy.
