"use client";

import { Suspense } from "react";

import { PeopleDirectoryView } from "@/features/entities/components/PeopleDirectoryView";

export default function PeoplePage() {
  return (
    <Suspense fallback={<p style={{ color: "#666" }}>Loading...</p>}>
      <PeopleDirectoryView />
    </Suspense>
  );
}
