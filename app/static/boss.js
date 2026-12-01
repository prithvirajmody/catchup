// Boss problems: when every concept in a lecture is mastered, one full exam-style problem unlocks (server.py "boss").
// Beating it gives the lecture a ★ on the Study plan and Exam prep charts. Started from Ctrl/⌘+K, the Study plan,
// Exam prep, or the unlock celebration; the tutor runs it and ends it with "Boss beaten." / "Boss retreat.".
(() => {
  const lectures = () => state.plan?.lectures || [];
  const findLec = (key) => lectures().find((l) => l.boss?.key === key);

  function bossStart(key) {
    const lec = findLec(key);
    if (!lec || !state.current) { announce("Open a session in this course first."); return; }
    if (state.running) { showError("Wait for the tutor to finish first."); return; }
    if (state.view !== "session") setView("session", false);
    send(`Boss problem: ${lec.title}. Give me one full exam-style problem that needs everything in this lecture.`, { boss: key });
  }

  // a small badge or button for a lecture heading
  window.bossBadge = (lec) => {
    const b = lec?.boss;
    if (!b) return "";
    if (b.state === "beaten") return `<span class="boss-badge" title="Boss problem beaten ${esc(b.beaten)}${b.tries > 1 ? ` (${b.tries} tries)` : ""}">★ Boss beaten</span>`;
    return `<button class="boss-open" data-boss="${esc(b.key)}" title="Every concept here is mastered: one full exam-style problem on all of it">Boss problem${b.tries ? " · try again" : ""}</button>`;
  };
  window.bossBadgeFor = (lecId, name) => window.bossBadge(lectures().find((l) => (lecId && l.lec === lecId) || l.title === name || l.name === name));
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-boss]");
    if (b) { e.preventDefault(); bossStart(b.dataset.boss); }
  });

  function chip() {
    const el = $("#boss-chip");
    if (!el) return;
    const b = state.current?.boss;
    el.hidden = !b;
    if (b) el.innerHTML = `<span>Boss problem · ${esc(b.title)}</span><button class="text-button" data-boss-end>Leave it for now</button>`;
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest("[data-boss-end]")) return;
    if (state.running) return showError("Wait for the tutor to finish first.");
    send("Let's leave the boss problem for now.", { boss: "end" });
  });

  window.bossAfterTurn = (doneEv) => {
    chip();
    if (!doneEv) return;
    if (doneEv.boss?.beaten) {
      window.celebrateShow?.({ title: "Boss beaten", lines: [doneEv.boss.title, "That lecture gets its star on the chart."], big: true });
      window.labEvent?.("catchup.boss_beaten", { key: doneEv.boss.key });
    }
    for (const u of doneEv.boss_unlocked || []) {
      window.celebrateShow?.({ title: "Boss problem unlocked", lines: [u.title, "Every concept here is mastered. Take it on from Ctrl/⌘+K or the Study plan when you're ready."] });
    }
    if (doneEv.boss || doneEv.boss_unlocked?.length) refreshSide?.().catch?.(() => {});
    if (doneEv.boss_missing) showError("That boss problem isn't unlocked (every concept in the lecture has to be mastered first).");
  };
  window.bossOpen = chip;

  window.bossCommands = () => {
    if (!state.current) return [];
    return lectures().filter((l) => l.boss?.state === "open")
      .map((l) => [`Boss problem: ${l.title}`, l.boss.tries ? `Try ${l.boss.tries + 1}: one full exam-style problem` : "Every concept mastered: one full exam-style problem on all of it", () => bossStart(l.boss.key)]);
  };
})();
