import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export interface SupabaseConfigStatus {
  configured: boolean;
  missingVars: string[];
}

export function getSupabaseConfigStatus(): SupabaseConfigStatus {
  const missingVars: string[] = [];

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()) {
    missingVars.push("NEXT_PUBLIC_SUPABASE_URL");
  }
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    missingVars.push("SUPABASE_SERVICE_ROLE_KEY");
  }

  return {
    configured: missingVars.length === 0,
    missingVars,
  };
}

let cachedAdminClient: SupabaseClient | null = null;

/**
 * Mengembalikan Supabase client khusus sisi server (Server Components, Server Actions, Route Handlers).
 * Memakai Service Role Key bersama SistemSAPA; jangan pernah diimpor di komponen browser.
 */
export function getSupabaseAdmin(): SupabaseClient {
  const status = getSupabaseConfigStatus();
  if (!status.configured) {
    throw new Error(
      `Konfigurasi Supabase belum diisi (${status.missingVars.join(", ")}).`
    );
  }

  if (!cachedAdminClient) {
    cachedAdminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!.trim(),
      process.env.SUPABASE_SERVICE_ROLE_KEY!.trim(),
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );
  }

  return cachedAdminClient;
}
