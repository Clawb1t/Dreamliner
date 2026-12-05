import { el, leavePage, app, nav, pageHead, topBar, type Session } from "./lib";
import { gameById } from "./games";

/** The game list /minigames opens on: one card per game this server has turned on. */
export function home(session: Session): void {
  leavePage();
  nav.home = () => home(session);
  const cards = session.games.flatMap((info) => {
    const game = gameById(info.id);
    if (!game) return [];
    return [
      el(
        "article",
        { class: `game-card game-${info.id}` },
        game.art(),
        el(
          "div",
          { class: "game-body" },
          el("div", { class: "game-title" }, el("h2", { textContent: info.name }), el("span", { class: "game-tags" }, ...game.tags.map((t) => el("span", { class: "tag", textContent: t })))),
          el("p", { class: "muted", textContent: info.blurb }),
          el("div", { class: "game-actions" }, ...game.actions(session)),
        ),
      ),
    ];
  });
  app.replaceChildren(
    el(
      "div",
      { class: "page" },
      topBar(session.guild.name),
      pageHead("Minigames", "Play right here in Discord. Pick a game to start."),
      el("div", { class: "group-label" }, "Games", el("span", { class: "count", textContent: String(cards.length) })),
      el("div", { class: "game-grid" }, ...cards),
    ),
  );
}
