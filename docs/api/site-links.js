// A TypeDoc plugin that ties the API reference to the rest of the site. Links written as "site:/docs/…" (typedoc.json) become
// relative to each page, so they work wherever the site is. The name at the top left leads to the front page, so it says so.
export function load(app) {
  app.renderer.on('endPage', (page) => {
    const up = '../'.repeat(page.url.split('/').length);
    page.contents = page.contents?.replace(/(class="title">)[^<]*/, '$1Barista').replaceAll('href="site:/', `href="${up}`);
  });
}
