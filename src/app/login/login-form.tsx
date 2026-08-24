"use client";

import { createBrowserClient } from "@supabase/ssr";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Input, Label, TextField } from "react-aria-components";

export function LoginForm({
  nextPath,
  supabaseUrl,
  supabasePublishableKey,
}: {
  readonly nextPath: string;
  readonly supabaseUrl: string;
  readonly supabasePublishableKey: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(formData: FormData) {
    setPending(true);
    setError(null);
    try {
      const supabase = createBrowserClient(supabaseUrl, supabasePublishableKey);
      const result = await supabase.auth.signInWithPassword({
        email: String(formData.get("email") ?? ""),
        password: String(formData.get("password") ?? ""),
      });
      if (result.error) throw result.error;
      router.replace(nextPath);
      router.refresh();
    } catch {
      setError("Sign-in failed. Check your credentials and try again.");
      setPending(false);
    }
  }

  return (
    <form className="login-form" action={signIn}>
      <TextField name="email" type="email" isRequired>
        <Label>Email</Label>
        <Input autoComplete="email" />
      </TextField>
      <TextField name="password" type="password" isRequired>
        <Label>Password</Label>
        <Input autoComplete="current-password" />
      </TextField>
      {error ? <p className="form-message is-error" role="alert">{error}</p> : null}
      <Button className="primary-button" type="submit" isPending={pending}>Sign in</Button>
    </form>
  );
}
