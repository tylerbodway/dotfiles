import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, run, closeOverlay, theme, home, props, exec, checking } from "herdr";

const FAV_KEY = "space-picker.favorites";
const RECENT_KEY = "space-picker.recents";

let cachedDirectories = null;

function compactHome(path, h) {
  if (!path) return "";
  if (path === h) return "~";
  if (path.startsWith(h + "/")) return "~" + path.slice(h.length);
  return path;
}

function expandHome(path, h) {
  if (!path) return h;
  if (path === "~") return h;
  if (path.startsWith("~/")) return h + path.slice(1);
  return path;
}

function getCurrentDir(h) {
  const p = panes().find((x) => x.focused);
  if (p?.cwd) return compactHome(p.cwd, h);
  const f = focused();
  if (f?.cwd) return compactHome(f.cwd, h);
  const activeSpace = spaces().find((s) => s.active);
  if (activeSpace?.folder) return compactHome(activeSpace.folder, h);
  return "~";
}

function getFavorites() {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return ["~/Code/groups", "~/Code/home"];
}

function saveFavorites(list) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(list));
  } catch {}
}

function getRecents(h, current, favorites) {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((p) => p && p !== "~" && p !== current && !favorites.includes(p)).slice(0, 3);
      }
    }
  } catch {}

  const fromPanes = panes()
    .map((p) => compactHome(p.cwd, h))
    .filter(Boolean);
  const fromSpaces = spaces()
    .map((s) => compactHome(s.folder, h))
    .filter(Boolean);

  const combined = Array.from(new Set([...fromPanes, ...fromSpaces, "~/Code/pco-api"]));
  return combined
    .filter((p) => p && p !== "~" && p !== current && !favorites.includes(p))
    .slice(0, 3);
}

function saveRecents(path) {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const existing = raw ? JSON.parse(raw) : [];
    const updated = [path, ...existing.filter((p) => p !== path)].slice(0, 15);
    localStorage.setItem(RECENT_KEY, JSON.stringify(updated));
  } catch {}
}

function fuzzyMatch(query, target) {
  if (!query) return { score: 0, matches: [] };
  const q = query.toLowerCase();
  const t = target.toLowerCase();

  const subIdx = t.indexOf(q);
  if (subIdx !== -1) {
    const matches = [];
    for (let i = 0; i < q.length; i++) matches.push(subIdx + i);
    let score = 1000 - subIdx;
    if (subIdx === 0 || t[subIdx - 1] === "/" || t[subIdx - 1] === "-" || t[subIdx - 1] === "_") {
      score += 500;
    }
    return { score, matches };
  }

  let qIdx = 0;
  let score = 0;
  const matches = [];
  let prevMatchIdx = -2;

  for (let i = 0; i < t.length && qIdx < q.length; i++) {
    if (t[i] === q[qIdx]) {
      matches.push(i);
      let charScore = 10;
      if (i === prevMatchIdx + 1) charScore += 20;
      if (i === 0 || t[i - 1] === "/" || t[i - 1] === "-" || t[i - 1] === "_" || t[i - 1] === ".") {
        charScore += 30;
      }
      score += charScore;
      prevMatchIdx = i;
      qIdx++;
    }
  }

  if (qIdx < q.length) return null;
  score -= target.length * 0.5;
  return { score, matches };
}

function highlightSegments(text, matches) {
  if (!matches || matches.length === 0) {
    return [{ text, highlight: false }];
  }
  const matchSet = new Set(matches);
  const segments = [];
  let currentText = "";
  let currentHighlight = matchSet.has(0);

  for (let i = 0; i < text.length; i++) {
    const isHl = matchSet.has(i);
    if (isHl !== currentHighlight) {
      if (currentText) segments.push({ text: currentText, highlight: currentHighlight });
      currentText = text[i];
      currentHighlight = isHl;
    } else {
      currentText += text[i];
    }
  }
  if (currentText) {
    segments.push({ text: currentText, highlight: currentHighlight });
  }
  return segments;
}

export default class SpacePicker extends View {
  init(_props, cx) {
    this.filter = "";
    this.at = 0;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.directories = cachedDirectories ?? [];

    this.input = InputState.new({ placeholder: "Search directories…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const pickable = this.getPickableRows();
      if (pickable[this.at]) this.go(pickable[this.at], cx);
    });

    this.input.focus();
    cx.timer.after(60, () => this.input.focus());

    if (checking()) return;

    cx.spawn(async (cx) => {
      const h = home();
      let dirs = [];
      try {
        const r = await exec("fd", [
          "-t", "d",
          "--max-depth", "3",
          "--hidden",
          "--exclude", "Library",
          "--exclude", "node_modules",
          "--exclude", ".git",
          "--exclude", ".Trash",
          "--exclude", ".cache",
          "--exclude", ".npm",
          "--exclude", ".cargo",
          "--exclude", ".rustup",
          ".",
          h
        ], { timeout: 10000 });
        if (r.code === 0 && r.stdout) {
          dirs = r.stdout.split("\n").filter(Boolean);
        }
      } catch {
        try {
          const r = await exec("find", [
            h,
            "-maxdepth", "3",
            "-type", "d",
            "-not", "-path", "*/Library*",
            "-not", "-path", "*/node_modules*",
            "-not", "-path", "*/.git*",
            "-not", "-path", "*/.Trash*",
            "-not", "-path", "*/.cache*",
            "-not", "-path", "*/.npm*",
            "-not", "-path", "*/.cargo*",
            "-not", "-path", "*/.rustup*"
          ], { timeout: 10000 });
          if (r.code === 0 && r.stdout) {
            dirs = r.stdout.split("\n").filter(Boolean);
          }
        } catch {}
      }

      const formatted = dirs
        .map((d) => compactHome(d.trim().replace(/\/$/, ""), h))
        .filter((d) => d && d !== "~");
      cachedDirectories = Array.from(new Set(formatted));
      this.directories = cachedDirectories;
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  clearRecents(cx) {
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify([]));
    } catch {}
    cx?.notify?.();
  }

  addFavorite(path, cx) {
    let favs = getFavorites();
    if (!favs.includes(path)) {
      favs = [...favs, path];
      saveFavorites(favs);
      cx?.notify?.();
    }
  }

  removeFavorite(path, cx) {
    let favs = getFavorites();
    if (favs.includes(path)) {
      favs = favs.filter((p) => p !== path);
      saveFavorites(favs);
      cx?.notify?.();
    }
  }

  toggleFavorite(path, cx) {
    const favs = getFavorites();
    if (favs.includes(path)) {
      this.removeFavorite(path, cx);
    } else {
      this.addFavorite(path, cx);
    }
  }

  go(item, _cx) {
    if (!item?.path) return;
    const h = home();
    const resolved = expandHome(item.path, h);
    saveRecents(item.path);
    this.close();
    run("space.new", { folder: resolved });
  }

  getDisplayData() {
    const h = home();
    const current = getCurrentDir(h);
    const favorites = getFavorites();
    const recents = getRecents(h, current, favorites);
    const query = this.filter.trim();

    if (!query) {
      const rows = [];
      rows.push({
        kind: "current",
        path: current,
        isCurrent: true,
        isFavorite: favorites.includes(current)
      });

      if (favorites.length > 0) {
        rows.push({ kind: "header", title: "Favorites" });
        for (const path of favorites) {
          rows.push({
            kind: "favorite",
            path,
            isCurrent: path === current,
            isFavorite: true
          });
        }
      }

      if (recents.length > 0) {
        rows.push({ kind: "header", title: "Recents" });
        for (const path of recents) {
          rows.push({
            kind: "recent",
            path,
            isCurrent: false,
            isFavorite: false
          });
        }
      }

      return rows;
    }

    const allCandidates = new Set([
      current,
      ...favorites,
      ...recents,
      ...this.directories
    ]);

    const matches = [];
    for (const path of allCandidates) {
      const m = fuzzyMatch(query, path);
      if (m) {
        const isFav = favorites.includes(path);
        const isCur = path === current;
        let score = m.score;
        if (isFav) score += 300;
        if (isCur) score += 200;
        matches.push({
          kind: "result",
          path,
          isCurrent: isCur,
          isFavorite: isFav,
          score,
          matchIndices: m.matches
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, 60);
  }

  getPickableRows() {
    return this.getDisplayData().filter((r) => r.kind !== "header");
  }

  render(cx) {
    const t = theme();
    const rows = this.getDisplayData();
    const pickable = rows.filter((r) => r.kind !== "header");

    if (pickable.length > 0) {
      this.at = Math.max(0, Math.min(this.at, pickable.length - 1));
    } else {
      this.at = 0;
    }

    const sel = pickable[this.at];

    return v_flex()
      .id("space-picker")
      .track_focus(this.handle)
      .w(580)
      .h(380)
      .min_h(0)
      .p(14)
      .gap(10)
      .bg(t.popover)
      .text_size(12.5)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          return this.close();
        }
        if (k === "down" || (k === "n" && e.modifiers.control) || (k === "j" && e.modifiers.control)) {
          if (pickable.length > 0) {
            this.at = (this.at + 1) % pickable.length;
            const nextSel = pickable[this.at];
            const targetIndex = rows.indexOf(nextSel);
            if (targetIndex >= 0) this.scroll.scroll_to_item(targetIndex);
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if (k === "up" || (k === "p" && e.modifiers.control) || (k === "k" && e.modifiers.control)) {
          if (pickable.length > 0) {
            this.at = (this.at + pickable.length - 1) % pickable.length;
            const prevSel = pickable[this.at];
            const targetIndex = rows.indexOf(prevSel);
            if (targetIndex >= 0) this.scroll.scroll_to_item(targetIndex);
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if ((k === "f" || k === "F") && (e.modifiers.control || e.modifiers.platform)) {
          if (sel?.path) {
            this.toggleFavorite(sel.path, cx);
            cx.stop_propagation();
          }
          return;
        }
        if (k === "enter") {
          if (sel) {
            this.go(sel, cx);
            cx.stop_propagation();
          }
        }
      })
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
          .child(
            div()
              .id("sp-esc")
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc")
          )
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .gap(2)
          .when(rows.length === 0, (el) =>
            el.child(
              h_flex()
                .h(48)
                .items_center()
                .justify_center()
                .text_size(12)
                .text_color(t.dim)
                .child("No matching directories")
            )
          )
          .children(
            rows.map((r) => {
              if (r.kind === "header") {
                const isRecents = r.title === "Recents";
                return h_flex()
                  .h(24)
                  .px(8)
                  .pt(6)
                  .pb(2)
                  .items_center()
                  .justify_between()
                  .child(
                    div()
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.dim)
                      .child(r.title)
                  )
                  .when(isRecents, (el) =>
                    el.child(
                      div()
                        .id("sp-clear-recents")
                        .px(5)
                        .py(1)
                        .rounded(3)
                        .text_size(10.5)
                        .text_color(t.dim)
                        .cursor_pointer()
                        .tooltip("Clear recents")
                        .hover((s) => s.bg(t.raised).text_color(t.foreground))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.clearRecents(cx);
                        })
                        .child("Clear")
                    )
                  );
              }

              const isSelected = r === sel;

              return h_flex()
                .id(`sp-row-${r.kind}-${r.path}`)
                .h(32)
                .px(8)
                .rounded(6)
                .items_center()
                .justify_between()
                .gap(8)
                .cursor_pointer()
                .when(isSelected, (el) => el.bg(t.hover))
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.go(r, cx))
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .items_center()
                    .gap(8)
                    .child(
                      svg("mods/workspace-chrome/folder.svg")
                        .size(14)
                        .flex_none()
                        .text_color(isSelected ? t.accent : t.muted)
                    )
                    .child(
                      r.matchIndices
                        ? h_flex()
                            .flex_1()
                            .min_w(0)
                            .overflow_hidden()
                            .items_center()
                            .children(
                              highlightSegments(r.path, r.matchIndices).map((seg) =>
                                div()
                                  .text_color(seg.highlight ? t.accent : isSelected ? t.foreground : t.muted)
                                  .when(seg.highlight, (d) => d.font_semibold())
                                  .child(seg.text)
                              )
                            )
                        : div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_color(isSelected ? t.foreground : t.muted)
                            .when(r.isCurrent, (d) => d.font_medium())
                            .child(r.path)
                    )
                )
                .child(
                  h_flex()
                    .flex_none()
                    .items_center()
                    .gap(6)
                    .when(Boolean(r.isCurrent), (el) =>
                      el.child(
                        div()
                          .text_size(11)
                          .text_color(t.dim)
                          .child("(current)")
                      )
                    )
                    .child(
                      div()
                        .id(`sp-action-${r.kind}-${r.path}`)
                        .size(22)
                        .rounded(4)
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_color(t.dim)
                        .tooltip(r.isFavorite ? "Remove favorite (ctrl+f)" : "Add favorite (ctrl+f)")
                        .cursor_pointer()
                        .hover((s) => s.bg(t.raised).text_color(t.foreground))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.toggleFavorite(r.path, cx);
                        })
                        .child(
                          r.isFavorite
                            ? svg("mods/workspace-chrome/x.svg").size(14).flex_none()
                            : svg("mods/space-picker/star.svg").size(14).flex_none()
                        )
                    )
                );
            })
          )
      )
      .child(
        h_flex()
          .h(18)
          .flex_none()
          .px(4)
          .items_center()
          .justify_between()
          .text_size(10.5)
          .text_color(t.dim)
          .child("↑↓ navigate · ↵ open · ctrl+f favorite · esc cancel")
      );
  }
}
