// ─────────────────────────────────────────────────────────────────────────────
// Workout Tracker — frontend configuration
//
// Fill these in after you deploy the Supabase backend (see README.md).
// The anon key is safe to ship in frontend code: Row Level Security in
// supabase/schema.sql is what actually protects the data. NEVER put the
// service role key in this file or anywhere in the frontend.
// ─────────────────────────────────────────────────────────────────────────────
window.APP_CONFIG = {
  // Sean's existing Supabase project (shared with Ironclad75; this app uses
  // its own separate tables — see supabase/schema.sql).
  SUPABASE_URL: "https://uqrnpaioezfljepdjyxn.supabase.co",

  // TODO: paste the project's "anon public" key
  // (Supabase dashboard → Project Settings → API → anon public).
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVxcm5wYWlvZXpmbGplcGRqeXhuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM0NzM3MDMsImV4cCI6MjEwOTA0OTcwM30.vv8dXIZcYYtpIfdo1d_6zxs0BqeuZxA6A_OykkspwQI",

  // TODO: paste the VAPID *public* key you generate for Web Push
  // (see README.md → "Generate VAPID keys"). The private key goes ONLY into
  // the Edge Function's secrets, never here.
  VAPID_PUBLIC_KEY: "BInByh_B0mCEnCfqNbj5KzHLVIvezp9fOnceS4iSUWKSQeRLXcIifuboyQBMZ4zSR5aznQ297VWdwYcY77ZFyaQ",
};
