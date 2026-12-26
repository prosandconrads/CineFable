/* Transactional project metadata. Each tab writes only its own changes.
   The separate media cache can be rebuilt without discarding queue IDs. */
"use strict";

function mergeShots(current, before, after) {
  const previous = new Map(before.map((s) => [s.id, s]));
  const desired = new Map(after.map((s) => [s.id, s]));
  const result = current.filter((s) => !previous.has(s.id) || desired.has(s.id));
  // Keep concurrent insertions. A reorder moves only shots this tab knows about.
  const positions = new Map(result.map((s) => [s.id, s]));
  const order = (shots) => shots.filter((s) => positions.has(s.id) && previous.has(s.id)).map((s) => s.id);
  const reordered = order(before).join(",") !== order(after).join(",");
  const retained = after.filter((s) => positions.has(s.id));
  let index = 0;
  for (let i = 0; i < result.length; i++) {
    if (!desired.has(result[i].id)) continue;
    const shot = reordered ? retained[index++] : desired.get(result[i].id);
    const old = previous.get(shot.id);
    const stored = positions.get(shot.id);
    result[i] = old && old.videoUrl !== shot.videoUrl ? { ...stored, videoUrl: shot.videoUrl } : stored;
  }
  for (let i = 0; i < after.length; i++) {
    const shot = after[i];
    if (previous.has(shot.id) || positions.has(shot.id)) continue;
    const next = after.slice(i + 1).find((s) => positions.has(s.id));
    const at = next ? result.findIndex((s) => s.id === next.id) : result.length;
    result.splice(at, 0, shot);
    positions.set(shot.id, shot);
  }
  return result;
}

function openProjectDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("cinefable-project", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("cards", { keyPath: "id" });
      request.result.createObjectStore("state");
    };
    let blocked = false;
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Close other tabs and retry opening storage."));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

function transact(db, changes, limit, sanitize) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["cards", "state"], changes.length ? "readwrite" : "readonly");
    const cards = tx.objectStore("cards");
    const state = tx.objectStore("state");
    const rows = cards.getAll();
    const shots = state.get("story");
    let snapshot;
    tx.onabort = () => reject(tx.error || new Error("Could not save changes"));
    tx.oncomplete = () => resolve(snapshot);
    shots.onsuccess = () => {
      try {
        applyChanges();
      } catch (err) {
        tx.abort();
        reject(err);
      }
    };
    function applyChanges() {
      const items = new Map(sanitize.gallery(rows.result).map((item) => [item.id, item]));
      let story = sanitize.story(shots.result);
      function put(item) {
        cards.put(item);
        items.set(item.id, item);
      }
      function remove(id) {
        cards.delete(id);
        items.delete(id);
      }
      for (const change of changes) {
        if (change.import && shots.result === undefined) {
          change.import.gallery.forEach(put);
          story = change.import.story;
          state.put(story, "story");
        }
        if (change.add && !items.has(change.add.id)) put(change.add);
        if (change.remove) change.remove.forEach(remove);
        if (change.pending && items.get(change.pending.id)?.status === "pending") put(change.pending);
        if (change.finish) {
          // Two tabs may poll the same job. Only the first completion applies.
          if (items.get(change.finish)?.status !== "pending") continue;
          remove(change.finish);
          change.results.forEach(put);
        }
        if (change.story) {
          story = mergeShots(story, change.story.before, change.story.after);
          state.put(story, "story");
        }
      }
      const gallery = [...items.values()].sort((a, b) => b.ts - a.ts);
      if (changes.length) {
        for (const row of gallery.filter((item) => item.status === "done").slice(limit)) remove(row.id);
      }
      snapshot = { gallery: gallery.filter((item) => items.has(item.id)), story };
    }
  });
}

function createProjectStore({ legacy, sanitize, limit, onChange, onFailure, onMigration }) {
  let db;
  let channel;
  let busy = false;
  let refresh = false;
  let failed = false;
  let backlog = [{ import: legacy }];
  let previousStory = structuredClone(legacy.story);
  try {
    channel = new BroadcastChannel("cinefable-changes");
    channel.onmessage = () => sync();
  } catch {}
  window.addEventListener("pageshow", () => sync());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) sync();
  });
  window.addEventListener("beforeunload", (e) => {
    if (backlog.some((change) => !change.import)) {
      e.preventDefault();
      e.returnValue = true;
    }
  });

  async function sync() {
    refresh = true;
    if (busy || failed) return;
    busy = true;
    try {
      if (!db) {
        db = await openProjectDb();
        db.onversionchange = () => { db.close(); db = null; };
      }
      while (refresh || backlog.length) {
        refresh = false;
        const batch = backlog.slice();
        const snapshot = await transact(db, batch, limit, sanitize);
        backlog.splice(0, batch.length);
        if (batch.some((change) => change.import)) onMigration();
        if (batch.some((change) => !change.import)) channel?.postMessage("refresh");
        if (!backlog.length) {
          previousStory = structuredClone(snapshot.story);
          onChange(snapshot);
        }
      }
    } catch (error) {
      failed = true;
      db?.close();
      db = null;
      onFailure(error);
    } finally {
      busy = false;
    }
  }

  return {
    sync,
    async current() {
      if (!db || failed || busy) return null;
      const snapshot = await transact(db, [], limit, sanitize);
      return busy || failed ? null : snapshot;
    },
    retry() {
      failed = false;
      return sync();
    },
    save(change, story) {
      if (story) {
        const after = structuredClone(story);
        change.story = { before: previousStory, after };
        previousStory = after;
      }
      backlog.push(structuredClone(change));
      return sync();
    },
  };
}

if (typeof module !== "undefined") module.exports = { mergeShots };
