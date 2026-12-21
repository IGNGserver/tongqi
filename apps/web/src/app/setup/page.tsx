"use client";

import React from "react";
import { useRouter } from "next/navigation";
import { SetupView } from "@/components/SetupView";
import { saveUserAuth } from "@/lib/storage";

export default function SetupPage() {
  const router = useRouter();
  return (
    <SetupView
      notice={null}
      onAuthenticated={(nextAuth) => {
        saveUserAuth(nextAuth);
        router.replace("/");
      }}
    />
  );
}
