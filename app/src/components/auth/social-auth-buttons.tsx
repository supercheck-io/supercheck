"use client";

import { Button } from "@/components/ui/button";
import { authClient, signIn } from "@/utils/auth-client";
import { useState, useEffect } from "react";
import { Loader2 } from "lucide-react";
import { AppleIcon, GitHubIcon, GoogleIcon } from "./social-icons";
import { Badge } from "@/components/ui/badge";
import { AuthCallout } from "./auth-shell";
import { useAppConfig } from "@/hooks/use-app-config";

interface SocialAuthButtonsProps {
  callbackUrl?: string;
  /** Where an account created by this sign-in continues; others use `callbackUrl`. */
  newUserCallbackUrl?: string;
  disabled?: boolean;
}

export function SocialAuthButtons({
  callbackUrl = "/",
  newUserCallbackUrl,
  disabled = false,
}: SocialAuthButtonsProps) {
  const [isGithubLoading, setIsGithubLoading] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [isAppleLoading, setIsAppleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { isGithubEnabled, isGoogleEnabled, isAppleEnabled, isLoading: isConfigLoading } = useAppConfig();
  
  // HYDRATION FIX: Initialize with null on server and client, then update in effect
  const [lastMethod, setLastMethod] = useState<string | null>(null);
  
  useEffect(() => {
    // Defer state update to avoid cascading renders
    const timer = setTimeout(() => {
      try {
        const method = authClient.getLastUsedLoginMethod?.() ?? null;
        setLastMethod(method);
      } catch {
        // Ignore errors reading from localStorage
      }
    }, 0);
    
    return () => clearTimeout(timer);
  }, []);

  const handleGitHubSignIn = async () => {
    try {
      setError(null);
      setIsGithubLoading(true);

      await signIn.social({
        provider: "github",
        callbackURL: callbackUrl,
        newUserCallbackURL: newUserCallbackUrl,
        errorCallbackURL: "/sign-in",
      });
    } catch (err) {
      console.error("GitHub sign in error:", err);
      setError("Failed to sign in with GitHub. Please try again.");
      setIsGithubLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    try {
      setError(null);
      setIsGoogleLoading(true);

      await signIn.social({
        provider: "google",
        callbackURL: callbackUrl,
        newUserCallbackURL: newUserCallbackUrl,
        errorCallbackURL: "/sign-in",
      });
    } catch (err) {
      console.error("Google sign in error:", err);
      setError("Failed to sign in with Google. Please try again.");
      setIsGoogleLoading(false);
    }
  };

  const handleAppleSignIn = async () => {
    try {
      setError(null);
      setIsAppleLoading(true);

      await signIn.social({
        provider: "apple",
        callbackURL: callbackUrl,
        newUserCallbackURL: newUserCallbackUrl,
        errorCallbackURL: "/sign-in",
      });
    } catch (err) {
      console.error("Apple sign in error:", err);
      setError("Failed to sign in with Apple. Please try again.");
      setIsAppleLoading(false);
    }
  };

  const isLoading = isGithubLoading || isGoogleLoading || isAppleLoading;
  const isDisabled = disabled || isLoading;

  // Don't render anything if no providers are configured (but wait for config to load first)
  if (!isConfigLoading && !isGoogleEnabled && !isGithubEnabled && !isAppleEnabled) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <AuthCallout variant="error">{error}</AuthCallout>
      )}

      <div className="flex flex-col gap-3">
        {isGoogleEnabled && (
          <div className="relative w-full">
            {lastMethod === "google" && (
              <Badge
                variant="secondary"
                className="absolute -top-1 -right-1 text-[10px] uppercase tracking-wide py-0 px-1.5 font-medium"
                data-testid="last-used-badge"
              >
                Last used
              </Badge>
            )}
            <Button
              type="button"
              variant={lastMethod === "google" ? "default" : "outline"}
              size="lg"
              className="w-full justify-center gap-3"
              onClick={handleGoogleSignIn}
              disabled={isDisabled}
              data-testid="login-google-button"
            >
              {isGoogleLoading ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <GoogleIcon className="h-5 w-5" />
              )}
              <span>Continue with Google</span>
            </Button>
          </div>
        )}

        {isGithubEnabled && (
          <div className="relative w-full">
            {lastMethod === "github" && (
              <Badge
                variant="secondary"
                className="absolute -top-1 -right-1 text-[10px] uppercase tracking-wide py-0 px-1.5 font-medium"
                data-testid="last-used-badge"
              >
                Last used
              </Badge>
            )}
            <Button
              type="button"
              variant={lastMethod === "github" ? "default" : "outline"}
              size="lg"
              className="w-full justify-center gap-3"
              onClick={handleGitHubSignIn}
              disabled={isDisabled}
              data-testid="login-github-button"
            >
              {isGithubLoading ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <GitHubIcon className="h-5 w-5" />
              )}
              <span>Continue with GitHub</span>
            </Button>
          </div>
        )}

        {isAppleEnabled && (
          <div className="relative w-full">
            {lastMethod === "apple" && (
              <Badge
                variant="secondary"
                className="absolute -top-1 -right-1 text-[10px] uppercase tracking-wide py-0 px-1.5 font-medium"
                data-testid="last-used-badge"
              >
                Last used
              </Badge>
            )}
            <Button
              type="button"
              variant={lastMethod === "apple" ? "default" : "outline"}
              size="lg"
              className="w-full justify-center gap-3"
              onClick={handleAppleSignIn}
              disabled={isDisabled}
              data-testid="login-apple-button"
            >
              {isAppleLoading ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <AppleIcon className="h-5 w-5" />
              )}
              <span>Continue with Apple</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
