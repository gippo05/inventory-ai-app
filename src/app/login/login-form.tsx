"use client";

import { createBrowserClient } from "@supabase/ssr";
import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import { Button, Input, Label, TextField } from "react-aria-components";

const subscribeToHydration = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

export interface SignInCredentials {
  readonly email: string;
  readonly password: string;
}

export interface SignInAuthResult {
  readonly error: { readonly message: string } | null;
}

export interface SignInNavigation {
  replace(href: string): void;
}

export async function completePasswordSignIn(
  authenticate: (credentials: SignInCredentials) => Promise<SignInAuthResult>,
  navigation: SignInNavigation,
  credentials: SignInCredentials,
  nextPath: string,
): Promise<boolean> {
  const result = await authenticate(credentials);
  if (result.error) return false;
  navigation.replace(nextPath);
  return true;
}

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
  const hydrated = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(formData: FormData) {
    setPending(true);
    setError(null);
    try {
      const supabase = createBrowserClient(supabaseUrl, supabasePublishableKey);
      const credentials = { email: String(formData.get("email") ?? ""), password: String(formData.get("password") ?? "") };
      const signedIn = await completePasswordSignIn((input) => supabase.auth.signInWithPassword(input), router, credentials, nextPath);
      if (!signedIn) {
        setError("Sign-in failed. Check your credentials and try again.");
        setPending(false);
      }
    } catch {
      setError("Sign-in failed. Check your credentials and try again.");
      setPending(false);
    }
  }

  return (
    <form className="login-form" action={signIn}>
      <TextField name="email" type="email" isRequired isDisabled={!hydrated}>
        <Label>Email</Label>
        <Input autoComplete="email" />
      </TextField>
      <TextField name="password" type="password" isRequired isDisabled={!hydrated}>
        <Label>Password</Label>
        <Input autoComplete="current-password" />
      </TextField>
      {error ? <p className="form-message is-error" role="alert">{error}</p> : null}
      <Button className="primary-button" type="submit" isDisabled={!hydrated} isPending={pending}>Sign in</Button>
    </form>
  );
}
