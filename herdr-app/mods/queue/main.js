import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  spaces,
  panes,
  focused,
  exec,
  run,
  theme,
  settings,
  window,
  props,
  shared,
  setShared,
  home,
  notify
} from "herdr";

const NOTES_KEY = "queue.notes";
const STOP = (_e, cx) => cx.stop_propagation();

const GREEN = "#7fa563";
const YELLOW = "#f3be7c";
const WHITE = "#cdcdcd";
const GREY = "#888899";

function linearIconColor(priority, t) {
  if (priority === 6) return GREEN; // in review -> green
  if (priority === 7) return YELLOW; // in progress -> yellow
  if (priority === 8) return WHITE; // to do -> white
  if (priority === 10) return t.muted || GREY; // backlog -> grey
  return t.muted || GREY;
}

function badgeTextColor(colorKey, t) {
  if (colorKey === "green" || colorKey === "done") return GREEN;
  if (colorKey === "yellow" || colorKey === "working") return YELLOW;
  if (colorKey === "white" || colorKey === "foreground") return WHITE;
  if (colorKey === "blocked") return t.blocked || "#d8647e";
  if (colorKey === "accent") return t.accent || "#6e94b2";
  if (colorKey === "dim" || colorKey === "grey") return t.muted || GREY;
  return t.muted || GREY;
}

function age(ms) {
  if (!ms || ms <= 0) return "<1m";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function openUrl(url) {
  if (url) exec("open", [url]).catch(() => null);
}

const PR_QUERY = `
query {
  viewer {
    login
  }
  reviewRequested: search(query: "type:pr state:open review-requested:@me", type: ISSUE, first: 30) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        reviewDecision
        repository {
          name
          nameWithOwner
        }
        latestReviews(first: 20) {
          nodes {
            author {
              login
            }
            state
          }
        }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              ... on User {
                login
              }
              ... on Team {
                name
                slug
              }
            }
          }
        }
      }
    }
  }
  authored: search(query: "type:pr state:open author:@me", type: ISSUE, first: 20) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        reviewDecision
        repository {
          name
          nameWithOwner
        }
        reviewThreads(first: 20) {
          nodes {
            isResolved
            isOutdated
            comments(first: 30) {
              nodes {
                author {
                  login
                }
                url
              }
            }
          }
        }
      }
    }
  }
  reviewed: search(query: "type:pr state:open reviewed-by:@me -author:@me", type: ISSUE, first: 20) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        reviewDecision
        repository {
          name
          nameWithOwner
        }
        reviewThreads(first: 20) {
          nodes {
            isResolved
            isOutdated
            comments(first: 30) {
              nodes {
                author {
                  login
                }
                url
              }
            }
          }
        }
      }
    }
  }
}
`;

export default class Queue extends View {
  init(_props, cx) {
    this.prs = [];
    this.prLoading = false;
    this.prError = null;

    this.userTeams = new Set();
    this.teamsLoaded = false;

    this.linearIssues = [];
    this.linearLoading = false;
    this.linearError = null;
    this.linearNeedsAuth = false;

    this.copiedId = null;

    this.noteInput = InputState.new({ placeholder: "+ Add Note (press Enter)…" });
    this.noteInput.on("submit", (_e, cx) => this.addNote(cx));

    this.refreshAll(cx);

    // Periodic refresh every 3 minutes
    cx.timer.every(180000, cx => this.refreshAll(cx));

    // Refresh when app window regains focus
    this.lastWindowActive = window()?.active !== false;
    cx.timer.every(2000, cx => {
      const active = window()?.active !== false;
      if (active && !this.lastWindowActive) {
        this.refreshAll(cx);
      }
      this.lastWindowActive = active;
    });
  }

  copyText(id, text, cx) {
    if (!text) return;
    try {
      cx.write_to_clipboard(text);
    } catch {
      exec("pbcopy", [], { timeout: 2000 }).catch(() => null);
    }
    this.copiedId = id;
    cx.timer.after(1500, cx => {
      if (this.copiedId === id) {
        this.copiedId = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  addNote(cx) {
    const text = (this.noteInput.value() ?? "").trim();
    if (!text) return;
    const currentNotes = shared(NOTES_KEY) || [];
    const newNote = {
      id: Date.now().toString(),
      text,
      createdAt: Date.now()
    };
    setShared(NOTES_KEY, [newNote, ...currentNotes]);
    this.noteInput.set_value("");
    cx.notify();
  }

  removeNote(id, cx) {
    const currentNotes = shared(NOTES_KEY) || [];
    setShared(NOTES_KEY, currentNotes.filter(n => n.id !== id));
    cx.notify();
  }

  refreshAll(cx) {
    this.fetchUserTeams(cx);
    this.fetchPRs(cx);
    this.fetchLinear(cx);
  }

  fetchUserTeams(cx) {
    if (this.teamsLoaded && this.userTeams.size > 0) return;
    cx.spawn(async cx => {
      try {
        const res = await exec("gh", ["api", "user/teams", "--jq", ".[].slug"], { timeout: 10000 });
        if (res.code === 0 && res.stdout) {
          const slugs = res.stdout.split("\n").map(s => s.trim().toLowerCase()).filter(Boolean);
          this.userTeams = new Set(slugs);
          this.teamsLoaded = true;
          cx.notify();
        }
      } catch {}
    });
  }

  fetchPRs(cx) {
    this.prLoading = true;
    this.prError = null;
    cx.notify();

    cx.spawn(async cx => {
      try {
        const res = await exec("gh", ["api", "graphql", "-f", `query=${PR_QUERY}`], { timeout: 15000 });
        if (res.code !== 0) {
          this.prError = res.stderr || "Failed to query GitHub PRs";
          this.prLoading = false;
          cx.notify();
          return;
        }

        const data = JSON.parse(res.stdout)?.data;
        if (!data) {
          this.prLoading = false;
          cx.notify();
          return;
        }

        const viewer = data.viewer?.login;
        const items = [];

        // Priority 2 & 3: Authored PRs
        for (const pr of data.authored?.nodes || []) {
          if (!pr || pr.isDraft) continue;

          // Priority 2: Ready to merge (approved)
          if (pr.reviewDecision === "APPROVED") {
            items.push({
              kind: "pr",
              priority: 2,
              id: `pr-appr-${pr.url}`,
              title: pr.title,
              url: pr.url,
              repo: pr.repository?.name || "",
              badgeText: "Ready to Merge",
              badgeColor: "done",
              subtitle: `${pr.repository?.name} #${pr.number}`
            });
            continue;
          }

          // Priority 3: PR of mine with open thread waiting for me
          // Only actionable if an unresolved thread exists where the LAST comment is NOT by viewer
          const unresolvedThreads = (pr.reviewThreads?.nodes || []).filter(t => !t.isResolved && !t.isOutdated);
          const needsMyReply = unresolvedThreads.some(t => {
            const comments = t.comments?.nodes || [];
            if (comments.length === 0) return false;
            const lastComment = comments[comments.length - 1];
            return lastComment && lastComment.author?.login !== viewer;
          });

          if (needsMyReply) {
            items.push({
              kind: "pr",
              priority: 3,
              id: `pr-mythread-${pr.url}`,
              title: pr.title,
              url: pr.url,
              repo: pr.repository?.name || "",
              badgeText: "Awaiting Reply",
              badgeColor: "blocked",
              subtitle: `${pr.repository?.name} #${pr.number} · Review on your PR`
            });
          }
        }

        // Priority 4: Reviewed PR with open threads waiting for me
        // Only actionable if viewer participated AND the LAST comment on the thread is NOT by viewer
        for (const pr of data.reviewed?.nodes || []) {
          if (!pr || pr.isDraft) continue;
          const unresolvedThreads = (pr.reviewThreads?.nodes || []).filter(t => !t.isResolved && !t.isOutdated);
          
          const threadWaitingOnMe = unresolvedThreads.find(t => {
            const comments = t.comments?.nodes || [];
            if (comments.length === 0) return false;
            const viewerParticipated = comments.some(c => c.author?.login === viewer);
            if (!viewerParticipated) return false;
            const lastComment = comments[comments.length - 1];
            // If the last comment was made by viewer, we are waiting on THEM, not the other way around
            return lastComment && lastComment.author?.login !== viewer;
          });

          if (threadWaitingOnMe) {
            items.push({
              kind: "pr",
              priority: 4,
              id: `pr-reply-${pr.url}`,
              title: pr.title,
              url: pr.url,
              repo: pr.repository?.name || "",
              badgeText: "Awaiting Reply",
              badgeColor: "working",
              subtitle: `${pr.repository?.name} #${pr.number} · Reply to your review`
            });
          }
        }

        // Priority 5 vs 9: Review requested (personal vs team)
        for (const pr of data.reviewRequested?.nodes || []) {
          if (!pr || pr.isDraft) continue;

          // If viewer already submitted a review on the latest revision, no action needed
          const alreadyReviewed = (pr.latestReviews?.nodes || []).some(r => r.author?.login === viewer);
          if (alreadyReviewed) continue;

          const reqs = pr.reviewRequests?.nodes || [];
          const isPersonal = reqs.some(r => r.requestedReviewer?.login === viewer);

          // Find if any of viewer's teams were requested
          const userTeams = this.userTeams;
          const isTeamRequested = reqs.some(r => {
            const slug = (r.requestedReviewer?.slug || "").toLowerCase();
            return userTeams.has(slug);
          });

          if (isPersonal) {
            // Priority 5: PR that needs my review personally
            items.push({
              kind: "pr",
              priority: 5,
              id: `pr-myreview-${pr.url}`,
              title: pr.title,
              url: pr.url,
              repo: pr.repository?.name || "",
              badgeText: "Needs Review",
              badgeColor: "accent",
              subtitle: `${pr.repository?.name} #${pr.number}`
            });
          } else if (isTeamRequested || (!isPersonal && reqs.some(r => r.requestedReviewer?.slug))) {
            // Priority 9: PR that needs my team review
            items.push({
              kind: "pr",
              priority: 9,
              id: `pr-teamreview-${pr.url}`,
              title: pr.title,
              url: pr.url,
              repo: pr.repository?.name || "",
              badgeText: "Needs Team Review",
              badgeColor: "selected",
              subtitle: `${pr.repository?.name} #${pr.number}`
            });
          }
        }

        this.prs = items;
      } catch (err) {
        this.prError = String(err);
      } finally {
        this.prLoading = false;
        cx.notify();
      }
    });
  }

  fetchLinear(cx) {
    this.linearLoading = true;
    this.linearError = null;
    this.linearNeedsAuth = false;
    cx.notify();

    cx.spawn(async cx => {
      try {
        const res = await exec("linear", ["issue", "query", "--all-teams", "--assignee", "@me", "-j"], { timeout: 15000 });
        if (res.code === 4 || (res.stderr && res.stderr.includes("API key"))) {
          this.linearNeedsAuth = true;
          this.linearLoading = false;
          cx.notify();
          return;
        }

        if (res.code !== 0) {
          this.linearError = res.stderr || "Linear CLI error";
          this.linearLoading = false;
          cx.notify();
          return;
        }

        const list = JSON.parse(res.stdout || "[]");
        const activeIssues = (Array.isArray(list) ? list : []).filter(issue => {
          const type = issue.state?.type;
          return type !== "completed" && type !== "canceled";
        });

        this.linearIssues = activeIssues;
      } catch (err) {
        this.linearError = String(err);
      } finally {
        this.linearLoading = false;
        cx.notify();
      }
    });
  }

  getFeedItems() {
    const feed = [];

    // 1. Priority 1: Agents needing me
    const blocked = agents().filter(a => a.status === "blocked");
    for (const a of blocked) {
      feed.push({
        kind: "agent",
        priority: 1,
        id: `agent-${a.address}`,
        title: a.title || a.pane_name || a.program?.name || "Agent",
        pane: a.pane,
        badgeText: "Needs you",
        badgeColor: "blocked",
        subtitle: `${a.space_name} › ${a.tab_name}`,
        timeAgo: a.since ? age(Date.now() - a.since) : ""
      });
    }

    // 2. PRs (priorities 2, 3, 4, 5, 9)
    for (const prItem of this.prs) {
      feed.push(prItem);
    }

    // 3. Linear Issues (priorities 7, 8, 10)
    const linearByPriority = { 7: [], 8: [], 10: [] };
    for (const issue of this.linearIssues) {
      const stateName = (issue.state?.name || "").toLowerCase();
      const stateType = issue.state?.type;

      // Filter out issues in review - waiting on reviewers,
      // and any required action will surface as a PR card.
      if (stateName.includes("review")) {
        continue;
      }

      let prio = 8; // default to-do
      let badge = "To Do";
      let badgeColor = "white";

      if (stateType === "started") {
        prio = 7;
        badge = "In Progress";
        badgeColor = "yellow";
      } else if (stateType === "backlog") {
        prio = 10;
        badge = "Backlog";
        badgeColor = "dim";
      }

      linearByPriority[prio].push({ ...issue, _badge: badge, _badgeColor: badgeColor });
    }

    // For each priority level, group sub-issues by parent
    for (const [prioStr, issues] of Object.entries(linearByPriority)) {
      const prio = Number(prioStr);
      if (issues.length === 0) continue;

      const parentGroups = new Map();
      const standalone = [];

      for (const issue of issues) {
        if (issue.parent) {
          const pKey = issue.parent.identifier || issue.parent.id;
          if (!parentGroups.has(pKey)) {
            parentGroups.set(pKey, { parent: issue.parent, items: [] });
          }
          parentGroups.get(pKey).items.push(issue);
        } else {
          standalone.push(issue);
        }
      }

      // Add parent cards (with nested sub-issues)
      for (const group of parentGroups.values()) {
        feed.push({
          kind: "linear_group",
          priority: prio,
          id: `linear-p-${group.parent.identifier || group.parent.id}-${prio}`,
          parent: group.parent,
          items: group.items,
          badgeText: group.items[0]._badge,
          badgeColor: group.items[0]._badgeColor,
          subtitle: `${group.items.length} sub-issue${group.items.length > 1 ? "s" : ""}`,
          repo: group.items[0].project?.name || null
        });
      }

      // Add standalone issue cards
      for (const issue of standalone) {
        feed.push({
          kind: "linear",
          priority: prio,
          id: `linear-${issue.identifier || issue.id}`,
          title: issue.title,
          identifier: issue.identifier,
          url: issue.url,
          badgeText: issue._badge,
          badgeColor: issue._badgeColor,
          subtitle: issue.identifier,
          repo: issue.project?.name || null
        });
      }
    }

    // 4. Notes (priority 11)
    const notes = shared(NOTES_KEY) || [];
    for (const note of notes) {
      feed.push({
        kind: "note",
        priority: 11,
        id: `note-${note.id}`,
        noteId: note.id,
        title: note.text,
        badgeText: "Note",
        badgeColor: "selected",
        subtitle: note.createdAt ? age(Date.now() - note.createdAt) : ""
      });
    }

    // Strictly sort by priority (1 to 11)
    feed.sort((a, b) => a.priority - b.priority);
    return feed;
  }

  renderHeader(t, totalCount, cx) {
    return h_flex().h(34).px(14).flex_none().items_center().justify_between().border_b(1).border_color(t.border)
      .child(h_flex().gap(6).items_center()
        .child(svg("mods/queue/queue.svg").size(14).text_color(t.muted))
        .child(div().font_semibold().text_size(12.5).child("Queue"))
        .when(totalCount > 0, el => el.child(
          div().px(5).py(0.5).rounded(4).bg(t.selected).text_color(t.foreground).text_size(10).font_semibold().child(String(totalCount))
        )))
      .child(h_flex().items_center().gap(4)
        .child(div().size(22).rounded(5).flex().items_center().justify_center().cursor_pointer()
          .hover(s => s.bg(t.hover))
          .tooltip("Refresh")
          .on_mouse_down("left", STOP)
          .on_click((_e, cx) => this.refreshAll(cx))
          .child(svg("mods/queue/refresh.svg").size(12).text_color(this.prLoading || this.linearLoading ? t.accent : t.muted))));
  }

  renderCopyButton(id, text, tooltip, t) {
    const isCopied = this.copiedId === id;
    return div().size(22).rounded(4).bg(t.selected).border_1().border_color(t.border).flex().items_center().justify_center().cursor_pointer()
      .hover(s => s.bg(t.hover))
      .tooltip(isCopied ? "Copied!" : tooltip)
      .on_mouse_down("left", STOP)
      .on_click((_e, cx) => {
        STOP(_e, cx);
        this.copyText(id, text, cx);
      })
      .child(isCopied
        ? svg("mods/workspace-chrome/check.svg").size(12).text_color(t.done || "#7fa563")
        : svg("mods/queue/copy.svg").size(11.5).text_color(t.muted));
  }

  renderCard(item, t) {
    // 1. Agent card (clicking focuses pane)
    if (item.kind === "agent") {
      return v_flex().id(item.id).mx(10).my(2.5).p(8).gap(5).rounded(7).bg(t.raised).border_1().border_color(t.border).cursor_pointer()
        .hover(s => s.border_color(t.blocked || t.accent))
        .on_mouse_down("left", STOP)
        .on_click(() => run("pane.focus", { pane: item.pane }))
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().items_center().gap(6).flex_1().min_w(0)
            .child(svg("icons/agent.svg").size(14).text_color(t.blocked || "#e06c75").flex_none())
            .child(div().px(5).py(1).rounded(3).bg(t.blocked ? `${t.blocked}26` : "#e06c7526")
              .text_color(t.blocked || "#e06c75").text_size(10).font_semibold().child("Needs you"))
            .child(div().text_size(10.5).text_color(t.dim).truncate().child(item.subtitle)))
          .when(Boolean(item.timeAgo), el => el.child(div().text_size(10).text_color(t.dim).flex_none().child(item.timeAgo))))
        .child(div().font_medium().text_size(12).text_color(t.foreground).child(item.title));
    }

    // 2. PR card (entire card linked to PR URL)
    if (item.kind === "pr") {
      const isApproved = item.priority === 2;
      return v_flex().id(item.id).mx(10).my(2.5).p(8).gap(5).rounded(7).bg(t.raised).border_1().border_color(t.border).cursor_pointer()
        .hover(s => s.border_color(t.accent))
        .on_mouse_down("left", STOP)
        .on_click(() => openUrl(item.url))
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().items_center().gap(6).flex_1().min_w(0)
            .child(svg("mods/queue/pr.svg").size(14).text_color(isApproved ? (t.done || GREEN) : t.accent).flex_none())
            .child(div().px(5).py(1).rounded(3).bg(t.selected)
              .text_color(isApproved ? (t.done || GREEN) : item.priority === 3 ? (t.blocked || "#e06c75") : item.priority === 4 ? (t.working || YELLOW) : t.accent)
              .text_size(10).font_semibold().child(item.badgeText))
            .child(div().text_size(10.5).text_color(t.dim).truncate().child(item.subtitle)))
          .child(this.renderCopyButton(item.id, item.url, "Copy PR URL", t)))
        .child(div().font_medium().text_size(12).text_color(t.foreground).child(item.title));
    }

    // 3. Linear standalone issue card (entire card linked to Linear URL)
    if (item.kind === "linear") {
      return v_flex().id(item.id).mx(10).my(2.5).p(8).gap(5).rounded(7).bg(t.raised).border_1().border_color(t.border).cursor_pointer()
        .hover(s => s.border_color(t.accent))
        .on_mouse_down("left", STOP)
        .on_click(() => openUrl(item.url))
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().items_center().gap(6).flex_1().min_w(0)
            .child(svg("mods/queue/linear.svg").size(13).text_color(linearIconColor(item.priority, t)).flex_none())
            .child(div().px(5).py(1).rounded(3).bg(t.selected).text_color(badgeTextColor(item.badgeColor, t)).text_size(10).font_semibold().child(item.badgeText))
            .child(div().text_size(10.5).text_color(t.dim).truncate().child(item.subtitle)))
          .child(this.renderCopyButton(item.id, item.url, "Copy issue URL", t)))
        .child(div().font_medium().text_size(12).text_color(t.foreground).child(item.title));
    }

    // 4. Linear parent group card with sub-issues
    if (item.kind === "linear_group") {
      const { parent, items } = item;
      return v_flex().id(item.id).mx(10).my(2.5).p(8).gap(6).rounded(7).bg(t.raised).border_1().border_color(t.border)
        // Parent header (linked to parent URL)
        .child(h_flex().items_center().justify_between().gap(6).pb(4).border_b(1).border_color(t.border).cursor_pointer()
          .hover(s => s.bg(t.hover))
          .on_mouse_down("left", STOP)
          .on_click(() => openUrl(parent.url))
          .child(h_flex().items_center().gap(6).flex_1().min_w(0)
            .child(svg("mods/queue/linear.svg").size(13).text_color(linearIconColor(item.priority, t)).flex_none())
            .child(div().px(5).py(1).rounded(3).bg(t.selected).text_color(badgeTextColor(item.badgeColor, t)).text_size(10).font_semibold().child(item.badgeText))
            .child(div().font_semibold().text_size(11).text_color(t.dim).child(parent.identifier || "Parent"))
            .child(div().font_medium().text_size(12).truncate().text_color(t.foreground).child(parent.title || parent.identifier)))
          .when(Boolean(parent.url), el => el.child(
            this.renderCopyButton(`parent-${parent.id || parent.identifier}`, parent.url, "Copy parent URL", t)
          )))
        // Sub-issues list (each sub-issue row is linked to its own URL)
        .child(v_flex().gap(3).pt(2).pl(12).border_l(1).border_color(t.border)
          .children(items.map(sub => h_flex().items_center().justify_between().gap(6).py(2).px(4).rounded(4).cursor_pointer()
            .hover(s => s.bg(t.hover))
            .on_mouse_down("left", STOP)
            .on_click(() => openUrl(sub.url))
            .child(h_flex().items_center().gap(6).flex_1().min_w(0)
              .child(div().font_medium().text_size(10.5).text_color(t.dim).child(sub.identifier))
              .child(div().text_size(11.5).truncate().text_color(t.foreground).child(sub.title)))
            .child(this.renderCopyButton(`sub-${sub.id || sub.identifier}`, sub.url, "Copy issue URL", t)))));
    }

    // 5. Note card (entire card can copy or show actions)
    if (item.kind === "note") {
      return v_flex().id(item.id).mx(10).my(2.5).p(8).gap(5).rounded(7).bg(t.raised).border_1().border_color(t.border)
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().items_center().gap(6).flex_1().min_w(0)
            .child(svg("mods/queue/note.svg").size(13).text_color(t.muted).flex_none())
            .child(div().px(5).py(1).rounded(3).bg(t.selected).text_color(t.muted).text_size(10).font_semibold().child("Note"))
            .when(Boolean(item.subtitle), el => el.child(div().text_size(10.5).text_color(t.dim).child(item.subtitle))))
          .child(h_flex().items_center().gap(4)
            .child(div().size(20).rounded(4).flex().items_center().justify_center().cursor_pointer()
              .hover(s => s.bg(t.selected))
              .tooltip("Dismiss note")
              .on_mouse_down("left", STOP)
              .on_click((_e, cx) => this.removeNote(item.noteId, cx))
              .child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.muted)))
            .child(this.renderCopyButton(item.id, item.title, "Copy note text", t))))
        .child(div().font_normal().text_size(12).text_color(t.foreground).child(item.title));
    }

    return null;
  }

  render(cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const feed = this.getFeedItems();

    return v_flex().id("queue").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(this.renderHeader(t, feed.length, cx))
      .child(v_flex().id("queue-content").flex_1().min_h(0).overflow_y_scrollbar().py(6)
        .when(Boolean(this.prError), el => el.child(
          div().mx(10).mb(6).p(6).rounded(6).bg(t.raised).text_size(11).text_color(t.blocked || "#e06c75").child(this.prError)
        ))
        .when(this.linearNeedsAuth, el => el.child(
          div().mx(10).mb(6).p(6).rounded(6).bg(t.raised).text_size(11.5).text_color(t.dim).child("Linear CLI needs auth. Run `linear auth login` in terminal.")
        ))
        .when(feed.length === 0, el => el.child(
          div().p(16).text_size(12.5).text_color(t.dim).text_center().child("All clear! Nothing waiting on you.")
        ))
        .children(feed.map(item => this.renderCard(item, t)))
        // Bottom quick-add input for Notes
        .child(h_flex().px(10).pt(8).pb(12).items_center().gap(6)
          .child(div().flex_1().min_w(0).child(Input.new(this.noteInput)))));
  }
}
