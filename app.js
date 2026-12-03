"use strict";
/* Workout Tracker — Sean (client) + Bethany (trainer)
   Plain-JS frontend talking to Supabase REST/Auth via supabase-js (CDN).
   All data protection lives in Row Level Security (supabase/schema.sql);
   this file only ever uses the anon key + the signed-in user's JWT. */

const cfg = window.APP_CONFIG || {};
const SECTIONS = ["Warm up", "Working sets", "Cool down"];

/* Nutrition: the four tracked numbers, in display order. Targets default to
   Bethany's maintenance numbers for Sean; the live values come from the
   nutrition_targets table (Bethany edits them in her Nutrition tab). */
const MACRO_FIELDS = [
  { key: "calories",  label: "Calories", unit: "" },
  { key: "protein_g", label: "Protein",  unit: "g" },
  { key: "carbs_g",   label: "Carbs",    unit: "g" },
  { key: "fat_g",     label: "Fat",      unit: "g" },
];
const DEFAULT_TARGETS = { calories: 3000, protein_g: 225, carbs_g: 300, fat_g: 100 };

let sb = null;               // supabase client
const state = {
  user: null,
  profile: null,             // { id, role, display_name }
  workouts: [],              // [{ id, title, exercises: [...] }]
  checks: new Set(),         // exercise_ids checked for the selected day
  completions: [],           // completion rows for the selected day
  clientDay: localDay(new Date()),
  editor: null,              // workout being edited in the dialog
  meals: [],                 // Sean's meal_entries for the selected day
  savedMeals: [],            // quick-add meals (seeded plan meals + his own)
  targets: { ...DEFAULT_TARGETS },
  mealEditor: null,          // meal entry being edited in the dialog
};

/* ── helpers ─────────────────────────────────────────────────────────── */
const $ = (sel) => document.querySelector(sel);
function localDay(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function toast(msg, ms = 3200) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._h);
  toast._h = setTimeout(() => (t.hidden = true), ms);
}
function prettyDay(dayStr) {
  const d = new Date(dayStr + "T12:00:00");
  return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

/* ── nutrition helpers (shared by the client + trainer views) ────────── */
function sumMeals(meals) {
  const totals = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  for (const m of meals) for (const f of MACRO_FIELDS) totals[f.key] += +m[f.key] || 0;
  return totals;
}
function macroBarsHtml(totals) {
  return MACRO_FIELDS.map((f) => {
    const target = state.targets[f.key] || 0;
    const val = totals[f.key];
    const pct = target ? Math.min(100, (val / target) * 100) : 0;
    return `<div class="macro-row">
      <div class="row between"><span>${f.label}</span>
      <span class="muted">${val.toLocaleString()} of ${target.toLocaleString()}${f.unit}</span></div>
      <div class="progressbar"><div style="width:${pct}%"></div></div>
    </div>`;
  }).join("");
}
async function loadTargets() {
  const { data } = await sb.from("nutrition_targets").select("*").eq("id", 1).maybeSingle();
  if (data) {
    state.targets = {
      calories: data.calories, protein_g: data.protein_g,
      carbs_g: data.carbs_g, fat_g: data.fat_g,
    };
  }
}

/* ── boot ────────────────────────────────────────────────────────────── */
document.addEventListener("DOMContentLoaded", init);

async function init() {
  if ("serviceWorker" in navigator) {
    try { await navigator.serviceWorker.register("sw.js"); }
    catch (e) { console.warn("SW registration failed", e); }
  }

  if (!window.supabase) {
    showLoginError("Could not load the Supabase library. Check your connection and reload.");
    return;
  }
  sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  if (String(cfg.SUPABASE_ANON_KEY).startsWith("PASTE")) {
    showLoginError("This copy of the app is not configured yet (config.js still has placeholder keys). See README.md.");
  }

  $("#login-form").addEventListener("submit", onLogin);
  $("#logout-btn").addEventListener("click", async () => { await sb.auth.signOut(); location.reload(); });

  const { data } = await sb.auth.getSession();
  if (data.session) await enterApp(data.session.user);
  else showView("login");
}

function showView(name) {
  $("#view-login").hidden = name !== "login";
  $("#view-app").hidden = name !== "app";
}
function showLoginError(msg) {
  const el = $("#login-error");
  el.textContent = msg;
  el.hidden = false;
}

async function onLogin(ev) {
  ev.preventDefault();
  $("#login-btn").disabled = true;
  showLoginError("");
  $("#login-error").hidden = true;
  const { data, error } = await sb.auth.signInWithPassword({
    email: $("#login-email").value.trim(),
    password: $("#login-password").value,
  });
  $("#login-btn").disabled = false;
  if (error) { showLoginError(error.message); return; }
  await enterApp(data.user);
}

async function enterApp(user) {
  state.user = user;
  const { data: profile, error } = await sb.from("profiles").select("*").eq("id", user.id).single();
  if (error || !profile) {
    showView("login");
    showLoginError("Signed in, but no profile was found for this account. Sean needs to add a row for you in the profiles table (see README.md).");
    return;
  }
  state.profile = profile;
  $("#whoami").textContent = `${profile.display_name || user.email} · ${profile.role === "trainer" ? "Trainer" : "Client"}`;
  showView("app");
  $("#view-client").hidden = profile.role !== "client";
  $("#view-trainer").hidden = profile.role !== "trainer";

  if (profile.role === "client") await initClient();
  else await initTrainer();
}

/* ── shared data loading ─────────────────────────────────────────────── */
async function loadWorkouts() {
  const { data: workouts, error } = await sb
    .from("workouts").select("id, title, created_at").order("created_at", { ascending: true });
  if (error) throw error;
  const { data: exercises, error: e2 } = await sb
    .from("exercises").select("*").order("sort_order", { ascending: true });
  if (e2) throw e2;
  state.workouts = workouts.map((w) => ({
    ...w,
    exercises: exercises.filter((e) => e.workout_id === w.id),
  }));
}

async function loadDayState(day) {
  const { data: checks, error } = await sb
    .from("day_checks").select("exercise_id").eq("user_id", state.user.id).eq("day", day);
  if (error) throw error;
  state.checks = new Set(checks.map((c) => c.exercise_id));
  const { data: comps } = await sb
    .from("completions").select("*").eq("user_id", state.user.id).eq("day", day);
  state.completions = comps || [];
}

/* ══ CLIENT ════════════════════════════════════════════════════════════ */
async function initClient() {
  const picker = $("#client-day-picker");
  picker.value = state.clientDay;
  picker.addEventListener("change", async () => {
    state.clientDay = picker.value;
    await loadDayState(state.clientDay);
    await loadNutrition(state.clientDay);
    renderClient();
    renderNutrition();
  });
  $("#add-meal-btn").addEventListener("click", () => openMealDialog(null));
  $("#meal-cancel").addEventListener("click", () => $("#meal-dialog").close());
  $("#meal-save").addEventListener("click", saveMealDialog);
  await loadWorkouts();
  await loadDayState(state.clientDay);
  await loadTargets();
  await loadNutrition(state.clientDay);
  renderClient();
  renderNutrition();
}

function renderClient() {
  $("#client-day-label").textContent =
    state.clientDay === localDay(new Date()) ? "Today" : prettyDay(state.clientDay);
  const wrap = $("#client-workouts");
  if (!state.workouts.length) {
    wrap.innerHTML = `<div class="card"><p class="muted">No workouts yet. Bethany will add them.</p></div>`;
    return;
  }
  wrap.innerHTML = state.workouts.map((w) => {
    const total = w.exercises.length;
    const done = w.exercises.filter((e) => state.checks.has(e.id)).length;
    const completed = state.completions.some((c) => c.workout_id === w.id);
    const sections = SECTIONS.map((sec) => {
      const exs = w.exercises.filter((e) => e.section === sec);
      if (!exs.length) return "";
      return `<div class="section-title">${esc(sec)}</div>` + exs.map((e) => `
        <label class="exercise ${state.checks.has(e.id) ? "done" : ""}">
          <input type="checkbox" data-check="${e.id}" data-workout="${w.id}" ${state.checks.has(e.id) ? "checked" : ""}>
          <span><span class="ex-name">${esc(e.name)}</span>
          ${e.detail ? `<br><span class="ex-detail">${esc(e.detail)}</span>` : ""}</span>
        </label>`).join("");
    }).join("");
    return `<div class="card workout-card">
      <div class="row between"><h2 style="margin:0">${esc(w.title)}</h2>
      ${completed ? `<span class="completed-badge">✓ Completed</span>` : ""}</div>
      <div class="progressbar"><div style="width:${total ? (done / total) * 100 : 0}%"></div></div>
      <div class="progress-text">${done} of ${total} exercises done</div>
      ${sections}
      <div class="row end"><button class="btn ghost small-btn" data-reset="${w.id}">Reset for the day</button></div>
    </div>`;
  }).join("");

  wrap.querySelectorAll("[data-check]").forEach((cb) =>
    cb.addEventListener("change", () => onToggleCheck(cb.dataset.workout, cb.dataset.check, cb.checked)));
  wrap.querySelectorAll("[data-reset]").forEach((b) =>
    b.addEventListener("click", () => onResetDay(b.dataset.reset)));
}

async function onToggleCheck(workoutId, exerciseId, checked) {
  const day = state.clientDay;
  if (checked) {
    state.checks.add(exerciseId);
    const { error } = await sb.from("day_checks")
      .insert({ user_id: state.user.id, exercise_id: exerciseId, day });
    if (error) { state.checks.delete(exerciseId); toast("Could not save that check. Try again."); renderClient(); return; }
  } else {
    state.checks.delete(exerciseId);
    const { error } = await sb.from("day_checks")
      .delete().eq("user_id", state.user.id).eq("exercise_id", exerciseId).eq("day", day);
    if (error) { state.checks.add(exerciseId); toast("Could not undo that check. Try again."); renderClient(); return; }
  }
  await syncCompletion(workoutId, day);
  renderClient();
}

async function syncCompletion(workoutId, day) {
  const w = state.workouts.find((x) => x.id === workoutId);
  if (!w || !w.exercises.length) return;
  const done = w.exercises.filter((e) => state.checks.has(e.id)).length;
  const already = state.completions.some((c) => c.workout_id === workoutId);

  if (done === w.exercises.length && !already) {
    const { data, error } = await sb.from("completions")
      .upsert({ workout_id: workoutId, user_id: state.user.id, day },
              { onConflict: "workout_id,user_id,day" })
      .select().single();
    if (error) { console.error(error); return; }
    state.completions.push(data);
    toast(`🎉 ${w.title} complete! Bethany is being notified.`);
    notifyTrainer(workoutId, day);
  } else if (done < w.exercises.length && already) {
    await sb.from("completions").delete()
      .eq("workout_id", workoutId).eq("user_id", state.user.id).eq("day", day);
    state.completions = state.completions.filter((c) => c.workout_id !== workoutId);
  }
}

async function notifyTrainer(workoutId, day) {
  try {
    const { error } = await sb.functions.invoke("workout-notify", {
      body: { workout_id: workoutId, day },
    });
    if (error) console.warn("workout-notify returned an error", error);
  } catch (e) {
    console.warn("workout-notify call failed (completion is still saved)", e);
  }
}

async function onResetDay(workoutId) {
  const w = state.workouts.find((x) => x.id === workoutId);
  if (!w) return;
  const ids = w.exercises.map((e) => e.id);
  const { error } = await sb.from("day_checks").delete()
    .eq("user_id", state.user.id).eq("day", state.clientDay).in("exercise_id", ids);
  if (error) { toast("Reset failed. Try again."); return; }
  ids.forEach((id) => state.checks.delete(id));
  await sb.from("completions").delete()
    .eq("workout_id", workoutId).eq("user_id", state.user.id).eq("day", state.clientDay);
  state.completions = state.completions.filter((c) => c.workout_id !== workoutId);
  renderClient();
  toast("Cleared for the day.");
}

/* ── client: nutrition ── */
async function loadNutrition(day) {
  const { data: meals, error } = await sb
    .from("meal_entries").select("*")
    .eq("user_id", state.user.id).eq("day", day)
    .order("created_at", { ascending: true });
  if (error) throw error;
  state.meals = meals || [];
  const { data: saved, error: e2 } = await sb
    .from("saved_meals").select("*")
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (e2) throw e2;
  state.savedMeals = saved || [];
}

function renderNutrition() {
  $("#nutrition-totals").innerHTML = macroBarsHtml(sumMeals(state.meals));

  const savedWrap = $("#nutrition-saved");
  savedWrap.innerHTML = state.savedMeals.map((m) => `
    <span class="saved-chip">
      <button type="button" class="btn small-btn" data-quick="${m.id}">${esc(m.name)} · ${m.calories} cal</button>
      ${m.user_id === state.user.id
        ? `<button type="button" class="btn danger small-btn" data-del-saved="${m.id}" title="Remove from quick-add">✕</button>`
        : ""}
    </span>`).join("") || `<span class="muted small">No saved meals yet.</span>`;
  savedWrap.querySelectorAll("[data-quick]").forEach((b) =>
    b.addEventListener("click", () => quickAddMeal(b.dataset.quick)));
  savedWrap.querySelectorAll("[data-del-saved]").forEach((b) =>
    b.addEventListener("click", () => deleteSavedMeal(b.dataset.delSaved)));

  const list = $("#nutrition-meals");
  list.innerHTML = state.meals.map((m) => `
    <div class="meal-row">
      <div>
        <div class="meal-name">${esc(m.name)}</div>
        <div class="meal-detail">${m.calories} cal · ${m.protein_g}P · ${m.carbs_g}C · ${m.fat_g}F</div>
      </div>
      <span class="row">
        <button type="button" class="btn small-btn" data-edit-meal="${m.id}">Edit</button>
        <button type="button" class="btn danger small-btn" data-del-meal="${m.id}">Delete</button>
      </span>
    </div>`).join("") || `<p class="muted">No meals logged for this day yet.</p>`;
  list.querySelectorAll("[data-edit-meal]").forEach((b) =>
    b.addEventListener("click", () =>
      openMealDialog(state.meals.find((m) => m.id === b.dataset.editMeal))));
  list.querySelectorAll("[data-del-meal]").forEach((b) =>
    b.addEventListener("click", () => deleteMeal(b.dataset.delMeal)));
}

async function quickAddMeal(savedId) {
  const s = state.savedMeals.find((m) => m.id === savedId);
  if (!s) return;
  const { data, error } = await sb.from("meal_entries")
    .insert({
      user_id: state.user.id, day: state.clientDay, name: s.name,
      calories: s.calories, protein_g: s.protein_g, carbs_g: s.carbs_g, fat_g: s.fat_g,
    })
    .select().single();
  if (error) { toast("Could not add that meal. Try again."); return; }
  state.meals.push(data);
  renderNutrition();
  toast(`${s.name} added.`);
}

function openMealDialog(meal) {
  state.mealEditor = meal ? { ...meal } : null;
  $("#meal-dialog-title").textContent = meal ? "Edit meal" : "Add meal";
  $("#meal-name").value = meal ? meal.name : "";
  $("#meal-calories").value = meal ? meal.calories : "";
  $("#meal-protein").value = meal ? meal.protein_g : "";
  $("#meal-carbs").value = meal ? meal.carbs_g : "";
  $("#meal-fat").value = meal ? meal.fat_g : "";
  $("#meal-save-quick").checked = false;
  $("#meal-save-row").hidden = !!meal;  // "also save to quick-add" is for new meals
  $("#meal-error").hidden = true;
  $("#meal-dialog").showModal();
}

async function saveMealDialog() {
  const errEl = $("#meal-error");
  const fail = (m) => { errEl.textContent = m; errEl.hidden = false; };
  const name = $("#meal-name").value.trim();
  const num = (sel) => {
    const v = parseInt($(sel).value, 10);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const values = {
    name,
    calories: num("#meal-calories"), protein_g: num("#meal-protein"),
    carbs_g: num("#meal-carbs"), fat_g: num("#meal-fat"),
  };
  if (!name) return fail("Give the meal a name.");
  if (MACRO_FIELDS.some((f) => values[f.key] === null))
    return fail("Calories and macros need to be whole numbers (0 or more).");

  if (state.mealEditor) {
    const { error } = await sb.from("meal_entries")
      .update(values).eq("id", state.mealEditor.id);
    if (error) return fail(error.message);
    Object.assign(state.meals.find((m) => m.id === state.mealEditor.id), values);
  } else {
    const { data, error } = await sb.from("meal_entries")
      .insert({ user_id: state.user.id, day: state.clientDay, ...values })
      .select().single();
    if (error) return fail(error.message);
    state.meals.push(data);
    if ($("#meal-save-quick").checked) {
      const { data: saved, error: e2 } = await sb.from("saved_meals")
        .insert({ user_id: state.user.id, ...values, sort_order: state.savedMeals.length })
        .select().single();
      if (!e2 && saved) state.savedMeals.push(saved);
    }
  }
  $("#meal-dialog").close();
  renderNutrition();
  toast("Meal saved.");
}

async function deleteMeal(id) {
  const m = state.meals.find((x) => x.id === id);
  if (!m || !confirm(`Delete "${m.name}" from this day?`)) return;
  const { error } = await sb.from("meal_entries").delete().eq("id", id);
  if (error) { toast("Delete failed."); return; }
  state.meals = state.meals.filter((x) => x.id !== id);
  renderNutrition();
}

async function deleteSavedMeal(id) {
  const s = state.savedMeals.find((x) => x.id === id);
  if (!s || !confirm(`Remove "${s.name}" from your quick-add list? Meals already logged stay.`)) return;
  const { error } = await sb.from("saved_meals").delete().eq("id", id);
  if (error) { toast("Delete failed."); return; }
  state.savedMeals = state.savedMeals.filter((x) => x.id !== id);
  renderNutrition();
}

/* ══ TRAINER ═══════════════════════════════════════════════════════════ */
async function initTrainer() {
  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => selectTab(t.dataset.tab)));
  $("#new-workout-btn").addEventListener("click", () => openEditor(null));
  $("#editor-cancel").addEventListener("click", () => $("#editor-dialog").close());
  $("#editor-save").addEventListener("click", saveEditor);
  document.querySelectorAll("[data-add-section]").forEach((b) =>
    b.addEventListener("click", () => {
      state.editor.exercises.push({ name: "", detail: "", section: b.dataset.addSection });
      renderEditorExercises();
    }));
  const pp = $("#progress-day-picker");
  pp.value = localDay(new Date());
  pp.addEventListener("change", renderProgress);
  $("#progress-refresh").addEventListener("click", renderProgress);
  const np = $("#nutrition-day-picker");
  np.value = localDay(new Date());
  np.addEventListener("change", renderTrainerNutrition);
  $("#nutrition-refresh").addEventListener("click", renderTrainerNutrition);
  $("#targets-form").addEventListener("submit", saveTargets);
  $("#enable-push-btn").addEventListener("click", enablePush);

  await loadWorkouts();
  renderTrainerWorkouts();
  await renderProgress();
  await loadTargets();
  fillTargetsForm();
  await renderTrainerNutrition();
  await refreshPushStatus();
}

function selectTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  ["workouts", "progress", "nutrition", "notify"].forEach((n) => ($("#tab-" + n).hidden = n !== name));
}

function renderTrainerWorkouts() {
  const wrap = $("#trainer-workouts");
  if (!state.workouts.length) {
    wrap.innerHTML = `<div class="card"><p class="muted">No workouts yet. Create the first one.</p></div>`;
    return;
  }
  wrap.innerHTML = state.workouts.map((w) => `
    <div class="card">
      <div class="row between">
        <h3 style="margin:0">${esc(w.title)}</h3>
        <span class="muted small">${w.exercises.length} exercises</span>
      </div>
      <div class="row end">
        <button class="btn" data-edit="${w.id}">Edit</button>
        <button class="btn danger" data-del="${w.id}">Delete</button>
      </div>
    </div>`).join("");
  wrap.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => openEditor(state.workouts.find((w) => w.id === b.dataset.edit))));
  wrap.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", () => deleteWorkout(b.dataset.del)));
}

async function deleteWorkout(id) {
  const w = state.workouts.find((x) => x.id === id);
  if (!confirm(`Delete "${w.title}" and all its exercises? Sean's check history for it goes too.`)) return;
  const { error } = await sb.from("workouts").delete().eq("id", id);
  if (error) { toast("Delete failed."); return; }
  await loadWorkouts();
  renderTrainerWorkouts();
  toast("Workout deleted.");
}

/* ── editor ── */
function openEditor(workout) {
  state.editor = workout
    ? { id: workout.id, title: workout.title, exercises: workout.exercises.map((e) => ({ ...e })) }
    : { id: null, title: "", exercises: [] };
  $("#editor-title").textContent = workout ? "Edit workout" : "New workout";
  $("#editor-workout-title").value = state.editor.title;
  $("#editor-error").hidden = true;
  renderEditorExercises();
  $("#editor-dialog").showModal();
}

function renderEditorExercises() {
  const wrap = $("#editor-exercises");
  const exs = state.editor.exercises;
  wrap.innerHTML = exs.map((e, i) => `
    <div class="editor-exercise">
      <input type="text" placeholder="Exercise name" value="${esc(e.name)}" data-field="name" data-i="${i}">
      <input type="text" placeholder="Sets / reps (e.g. 3x12)" value="${esc(e.detail || "")}" data-field="detail" data-i="${i}">
      <div class="row">
        <select data-field="section" data-i="${i}">
          ${SECTIONS.map((s) => `<option ${s === e.section ? "selected" : ""}>${s}</option>`).join("")}
        </select>
        <button type="button" class="btn small-btn" data-move="-1" data-i="${i}" ${i === 0 ? "disabled" : ""}>↑</button>
        <button type="button" class="btn small-btn" data-move="1" data-i="${i}" ${i === exs.length - 1 ? "disabled" : ""}>↓</button>
        <button type="button" class="btn danger small-btn" data-remove="${i}">Remove</button>
      </div>
    </div>`).join("") || `<p class="muted">No exercises yet — add some below.</p>`;

  wrap.querySelectorAll("[data-field]").forEach((inp) =>
    inp.addEventListener("input", () => { state.editor.exercises[+inp.dataset.i][inp.dataset.field] = inp.value; }));
  wrap.querySelectorAll("[data-move]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = +b.dataset.i, j = i + (+b.dataset.move);
      [exs[i], exs[j]] = [exs[j], exs[i]];
      renderEditorExercises();
    }));
  wrap.querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", () => { exs.splice(+b.dataset.remove, 1); renderEditorExercises(); }));
}

async function saveEditor() {
  const ed = state.editor;
  const title = $("#editor-workout-title").value.trim();
  const errEl = $("#editor-error");
  const fail = (m) => { errEl.textContent = m; errEl.hidden = false; };
  if (!title) return fail("Give the workout a title.");
  if (ed.exercises.some((e) => !e.name.trim())) return fail("Every exercise needs a name.");

  let workoutId = ed.id;
  if (workoutId) {
    const { error } = await sb.from("workouts").update({ title }).eq("id", workoutId);
    if (error) return fail(error.message);
  } else {
    const { data, error } = await sb.from("workouts")
      .insert({ title, created_by: state.user.id }).select().single();
    if (error) return fail(error.message);
    workoutId = data.id;
  }

  // Diff exercises: update kept ones, insert new ones, delete removed ones.
  // (Kept exercises keep their ids, so Sean's check history survives edits.)
  const before = (state.workouts.find((w) => w.id === workoutId) || { exercises: [] }).exercises;
  const keptIds = new Set(ed.exercises.filter((e) => e.id).map((e) => e.id));
  for (const old of before) {
    if (!keptIds.has(old.id)) await sb.from("exercises").delete().eq("id", old.id);
  }
  for (let i = 0; i < ed.exercises.length; i++) {
    const e = ed.exercises[i];
    const row = { workout_id: workoutId, name: e.name.trim(), detail: e.detail.trim(), section: e.section, sort_order: i };
    if (e.id) {
      const { error } = await sb.from("exercises").update(row).eq("id", e.id);
      if (error) return fail(error.message);
    } else {
      const { error } = await sb.from("exercises").insert(row);
      if (error) return fail(error.message);
    }
  }

  $("#editor-dialog").close();
  await loadWorkouts();
  renderTrainerWorkouts();
  toast("Workout saved.");
}

/* ── trainer: Sean's progress ── */
async function renderProgress() {
  const day = $("#progress-day-picker").value || localDay(new Date());
  const wrap = $("#progress-summary");
  const { data: checks } = await sb.from("day_checks").select("exercise_id").eq("day", day);
  const { data: comps } = await sb.from("completions").select("*").eq("day", day);
  const checkedSet = new Set((checks || []).map((c) => c.exercise_id));
  const compSet = new Set((comps || []).map((c) => c.workout_id));

  wrap.innerHTML = state.workouts.map((w) => {
    const done = w.exercises.filter((e) => checkedSet.has(e.id)).length;
    const comp = (comps || []).find((c) => c.workout_id === w.id);
    return `<div class="card">
      <div class="row between"><strong>${esc(w.title)}</strong>
      ${compSet.has(w.id) ? `<span class="completed-badge">✓ Completed ${comp ? new Date(comp.completed_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""}</span>` : ""}</div>
      <div class="progressbar"><div style="width:${w.exercises.length ? (done / w.exercises.length) * 100 : 0}%"></div></div>
      <div class="progress-text">${done} of ${w.exercises.length} exercises checked on ${esc(day)}</div>
    </div>`;
  }).join("") || `<p class="muted">No workouts yet.</p>`;

  const { data: history } = await sb.from("completions")
    .select("*").order("completed_at", { ascending: false }).limit(30);
  const titles = Object.fromEntries(state.workouts.map((w) => [w.id, w.title]));
  $("#completion-history").innerHTML = (history || []).map((c) => `
    <div class="history-item">✓ <strong>${esc(titles[c.workout_id] || "Workout")}</strong>
    — ${esc(c.day)} at ${new Date(c.completed_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</div>`
  ).join("") || `<p class="muted">No completions yet.</p>`;
}

/* ── trainer: Sean's nutrition ── */
async function renderTrainerNutrition() {
  const day = $("#nutrition-day-picker").value || localDay(new Date());

  const { data: dayMeals } = await sb.from("meal_entries")
    .select("*").eq("day", day).order("created_at", { ascending: true });
  const meals = dayMeals || [];
  $("#nutrition-summary").innerHTML = `<div class="card">
    ${macroBarsHtml(sumMeals(meals))}
    ${meals.length
      ? `<div class="section-title">Meals</div>` + meals.map((m) => `
        <div class="history-item">${esc(m.name)} — ${m.calories} cal · ${m.protein_g}P · ${m.carbs_g}C · ${m.fat_g}F</div>`).join("")
      : `<p class="muted">No meals logged on ${esc(day)}.</p>`}
  </div>`;

  // Last 7 days, ending on the selected day.
  const end = new Date(day + "T12:00:00");
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(end);
    d.setDate(d.getDate() - i);
    days.push(localDay(d));
  }
  const { data: week } = await sb.from("meal_entries")
    .select("*").gte("day", days[0]).lte("day", days[6]);
  const byDay = {};
  for (const m of week || []) (byDay[m.day] = byDay[m.day] || []).push(m);
  $("#nutrition-week").innerHTML = days.map((d) => {
    const logged = byDay[d] || [];
    if (!logged.length)
      return `<div class="history-item">${esc(prettyDay(d))} — <span class="muted">no meals logged</span></div>`;
    const t = sumMeals(logged);
    const hit = t.protein_g >= state.targets.protein_g;
    return `<div class="history-item">${esc(prettyDay(d))} — ${t.calories.toLocaleString()} cal · Protein ${t.protein_g}g ${hit ? "✓ target hit" : "✗ under target"}</div>`;
  }).join("");
}

function fillTargetsForm() {
  $("#target-calories").value = state.targets.calories;
  $("#target-protein").value = state.targets.protein_g;
  $("#target-carbs").value = state.targets.carbs_g;
  $("#target-fat").value = state.targets.fat_g;
}

async function saveTargets(ev) {
  ev.preventDefault();
  const num = (sel) => {
    const v = parseInt($(sel).value, 10);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const values = {
    calories: num("#target-calories"), protein_g: num("#target-protein"),
    carbs_g: num("#target-carbs"), fat_g: num("#target-fat"),
  };
  if (MACRO_FIELDS.some((f) => values[f.key] === null)) {
    toast("Targets need to be whole numbers (0 or more).");
    return;
  }
  const { error } = await sb.from("nutrition_targets")
    .upsert({ id: 1, ...values, updated_at: new Date().toISOString() }, { onConflict: "id" });
  if (error) { toast("Could not save targets."); return; }
  state.targets = values;
  toast("Targets saved.");
  await renderTrainerNutrition();
}

/* ── trainer: push subscription ── */
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function refreshPushStatus() {
  const el = $("#push-status");
  if (!("PushManager" in window)) { el.textContent = "This browser does not support Web Push."; return; }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  el.textContent = sub
    ? "Notifications are ON for this device."
    : `Notifications are off for this device. Permission: ${Notification.permission}.`;
}

async function enablePush() {
  const el = $("#push-status");
  try {
    if (String(cfg.VAPID_PUBLIC_KEY).startsWith("PASTE")) {
      el.textContent = "The app is not configured with a VAPID public key yet (config.js). See README.md.";
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") { el.textContent = "Permission was not granted."; return; }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.VAPID_PUBLIC_KEY),
      });
    }
    const j = sub.toJSON();
    const { error } = await sb.from("push_subscriptions").upsert({
      user_id: state.user.id,
      endpoint: j.endpoint,
      p256dh: j.keys.p256dh,
      auth: j.keys.auth,
      user_agent: navigator.userAgent,
    }, { onConflict: "endpoint" });
    if (error) throw error;
    el.textContent = "Notifications are ON for this device. You're all set.";
    toast("Notifications enabled.");
  } catch (e) {
    console.error(e);
    el.textContent = "Could not enable notifications: " + e.message;
  }
}
