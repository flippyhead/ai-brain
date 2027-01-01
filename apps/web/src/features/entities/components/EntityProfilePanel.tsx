"use client";

import { api } from "@repo/db/convex/_generated/api";
import type { Id } from "@repo/db/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import { useEffect, useState } from "react";

import { ThoughtCard } from "@/features/thoughts/components/ThoughtCard";
import { factStatusLabel } from "@/lib/fact-status";

import {
  type DirectoryEntity,
  type EntityKind,
  formatFactValue,
  formatPredicate,
  parseAliasesInput,
  rankMergeCandidates,
} from "../helpers";

export type SelectedEntityTarget =
  | { type: "entity"; id: Id<"entities"> }
  | { type: "name"; name: string }
  | null;

interface EntityProfilePanelProps {
  selected: SelectedEntityTarget;
  directoryEntities: DirectoryEntity[];
  onSelectEntity: (id: Id<"entities">) => void;
  onSelectName: (name: string) => void;
}

const kindBadgeColors: Record<EntityKind, { bg: string; fg: string }> = {
  person: { bg: "#fce4ec", fg: "#880e4f" },
  organization: { bg: "#e3f2fd", fg: "#0d47a1" },
  project: { bg: "#e8f5e9", fg: "#1b5e20" },
  place: { bg: "#fff3e0", fg: "#e65100" },
  other: { bg: "#f5f5f5", fg: "#424242" },
};

export function EntityProfilePanel({
  selected,
  directoryEntities,
  onSelectEntity,
  onSelectName,
}: EntityProfilePanelProps) {
  const [includeHistorical, setIncludeHistorical] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editAliases, setEditAliases] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const [showMerge, setShowMerge] = useState(false);
  const [mergeOtherId, setMergeOtherId] = useState<string>("");
  const [mergeDirection, setMergeDirection] = useState<
    "absorb_other" | "into_other"
  >("absorb_other");
  const [merging, setMerging] = useState(false);

  const [creatingProfile, setCreatingProfile] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const queryArgs =
    selected === null
      ? "skip"
      : selected.type === "entity"
        ? { entityId: selected.id, includeHistorical }
        : { name: selected.name, includeHistorical };

  const profile = useQuery(api.models.facts.public.getEntityProfile, queryArgs);
  const createEntity = useMutation(api.models.facts.public.createEntity);
  const updateEntity = useMutation(api.models.facts.public.updateEntity);
  const mergeEntities = useMutation(api.models.facts.public.mergeEntities);
  const setIsMe = useMutation(api.models.facts.public.setIsMe);

  // Reset transient forms when switching to a different entity/person.
  const selectionKey =
    selected === null
      ? "none"
      : selected.type === "entity"
        ? `entity:${selected.id}`
        : `name:${selected.name}`;

  useEffect(() => {
    setEditing(false);
    setShowMerge(false);
    setMergeOtherId("");
    setMergeDirection("absorb_other");
    setErrorMessage(null);
    setStatusMessage(null);
  }, [selectionKey]);

  if (selected === null) {
    return (
      <div
        style={{
          border: "1px solid #e0e0e0",
          borderRadius: 8,
          padding: 32,
          color: "#666",
          background: "#fafafa",
        }}
      >
        Select a person or entity from the left, or search for any name to see
        everything your brain knows about them.
      </div>
    );
  }

  if (profile === undefined) {
    return <p style={{ color: "#666", marginTop: 0 }}>Loading profile...</p>;
  }

  if (profile === null) {
    return (
      <div
        style={{
          border: "1px solid #e0e0e0",
          borderRadius: 8,
          padding: 24,
          color: "#666",
        }}
      >
        No matching person or entity found.
      </div>
    );
  }

  const entity = profile.entity;
  const mergeCandidates = entity
    ? rankMergeCandidates(
        {
          id: entity.id as string,
          kind: entity.kind,
          canonicalName: entity.canonicalName,
          aliases: entity.aliases,
        },
        directoryEntities,
      )
    : [];

  const effectiveMergeOther =
    mergeCandidates.find((item) => item.candidate.id === mergeOtherId)
      ?.candidate ?? mergeCandidates[0]?.candidate;

  const startEdit = () => {
    if (!entity) return;
    setEditName(entity.canonicalName);
    setEditAliases(entity.aliases.join(", "));
    setEditing(true);
    setShowMerge(false);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!entity || !editName.trim()) return;
    setSavingEdit(true);
    setErrorMessage(null);
    try {
      const result = await updateEntity({
        entityId: entity.id,
        canonicalName: editName.trim(),
        aliases: parseAliasesInput(editAliases),
      });
      setEditing(false);
      setStatusMessage(
        result.updatedFacts > 0
          ? `Saved changes and updated ${result.updatedFacts} fact${result.updatedFacts === 1 ? "" : "s"}.`
          : "Saved changes.",
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to update entity",
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const handleMerge = async () => {
    if (!entity || !effectiveMergeOther) return;
    const sourceEntityId = (
      mergeDirection === "absorb_other" ? effectiveMergeOther.id : entity.id
    ) as Id<"entities">;
    const targetEntityId = (
      mergeDirection === "absorb_other" ? entity.id : effectiveMergeOther.id
    ) as Id<"entities">;

    setMerging(true);
    setErrorMessage(null);
    try {
      const result = await mergeEntities({ sourceEntityId, targetEntityId });
      setShowMerge(false);
      setMergeOtherId("");
      setStatusMessage(
        `Merged into ${result.targetName}: moved ${result.movedSubjectFacts} fact${result.movedSubjectFacts === 1 ? "" : "s"}, ${result.movedReferencingFacts} relationship${result.movedReferencingFacts === 1 ? "" : "s"}, and ${result.movedThoughtLinks} linked thought${result.movedThoughtLinks === 1 ? "" : "s"}${result.deduplicatedFacts > 0 ? ` (${result.deduplicatedFacts} duplicate fact${result.deduplicatedFacts === 1 ? "" : "s"} superseded)` : ""}.`,
      );
      if (targetEntityId !== entity.id) {
        onSelectEntity(targetEntityId);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to merge entities",
      );
    } finally {
      setMerging(false);
    }
  };

  const handleToggleMe = async () => {
    if (!entity) return;
    const isMe = !profile.isMe;
    setErrorMessage(null);
    try {
      await setIsMe({ entityId: entity.id, isMe });
      setStatusMessage(
        isMe
          ? `“I”, “me” and “my” now mean ${entity.canonicalName}.`
          : "This profile is no longer linked as you.",
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to update your profile",
      );
    }
  };

  const handleCreateProfile = async () => {
    if (!profile.lookupName) return;
    setCreatingProfile(true);
    setErrorMessage(null);
    try {
      const created = await createEntity({
        kind: "person",
        name: profile.lookupName,
      });
      onSelectEntity(created.id);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to create profile",
      );
    } finally {
      setCreatingProfile(false);
    }
  };

  const badgeColors = entity
    ? kindBadgeColors[entity.kind]
    : { bg: "#f3e5f5", fg: "#6a1b9a" };

  return (
    <div>
      {/* Header card */}
      <div
        style={{
          border: "1px solid #e0e0e0",
          borderRadius: 8,
          padding: 20,
          background: "#fff",
          marginBottom: 20,
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <h2 style={{ margin: 0, fontSize: 22 }}>
                {entity ? entity.canonicalName : profile.lookupName}
              </h2>
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: 4,
                  fontSize: 12,
                  background: badgeColors.bg,
                  color: badgeColors.fg,
                }}
              >
                {entity ? entity.kind : "mentioned"}
              </span>
              {profile.isMe && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: 4,
                    fontSize: 12,
                    background: "#0070f3",
                    color: "#fff",
                  }}
                >
                  you
                </span>
              )}
            </div>
            {entity && (
              <div
                style={{
                  marginTop: 6,
                  fontSize: 12,
                  color: "#777",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                }}
              >
                {entity.key}
              </div>
            )}
            {entity && entity.aliases.length > 0 && (
              <div
                style={{
                  display: "flex",
                  gap: 6,
                  flexWrap: "wrap",
                  marginTop: 10,
                  alignItems: "center",
                }}
              >
                <span style={{ fontSize: 12, color: "#888" }}>Also known as:</span>
                {entity.aliases.map((alias) => (
                  <span
                    key={alias}
                    style={{
                      padding: "2px 8px",
                      borderRadius: 4,
                      fontSize: 12,
                      background: "#f5f5f5",
                      color: "#444",
                    }}
                  >
                    {alias}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            {entity ? (
              <>
                <button
                  type="button"
                  onClick={startEdit}
                  style={{
                    padding: "6px 12px",
                    borderRadius: 4,
                    border: "1px solid #ddd",
                    background: "#fff",
                    cursor: "pointer",
                    fontSize: 13,
                  }}
                >
                  Edit
                </button>
                {entity.kind === "person" && (
                  <button
                    type="button"
                    onClick={handleToggleMe}
                    style={{
                      padding: "6px 12px",
                      borderRadius: 4,
                      border: "1px solid #ddd",
                      background: "#fff",
                      cursor: "pointer",
                      fontSize: 13,
                    }}
                  >
                    {profile.isMe ? "Not me" : "This is me"}
                  </button>
                )}
                {mergeCandidates.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowMerge(!showMerge);
                      setEditing(false);
                      setErrorMessage(null);
                      if (!showMerge && !mergeOtherId && mergeCandidates[0]) {
                        setMergeOtherId(mergeCandidates[0].candidate.id);
                      }
                    }}
                    style={{
                      padding: "6px 12px",
                      borderRadius: 4,
                      border: "1px solid #ddd",
                      background: showMerge ? "#f5f5f5" : "#fff",
                      cursor: "pointer",
                      fontSize: 13,
                    }}
                  >
                    Merge duplicate
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                disabled={creatingProfile}
                onClick={handleCreateProfile}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "none",
                  background: "#0070f3",
                  color: "#fff",
                  cursor: creatingProfile ? "wait" : "pointer",
                  fontSize: 13,
                }}
              >
                {creatingProfile ? "Creating..." : "Create person profile"}
              </button>
            )}
            <label style={{ fontSize: 13, color: "#666", marginLeft: 4 }}>
              <input
                type="checkbox"
                checked={includeHistorical}
                onChange={(e) => setIncludeHistorical(e.target.checked)}
                style={{ marginRight: 6 }}
              />
              Show history
            </label>
          </div>
        </div>

        {/* Summary counts */}
        <div
          style={{
            display: "flex",
            gap: 16,
            marginTop: 14,
            paddingTop: 12,
            borderTop: "1px solid #f0f0f0",
            fontSize: 13,
            color: "#666",
            flexWrap: "wrap",
          }}
        >
          <span>
            <strong style={{ color: "#111" }}>
              {profile.subjectFacts.length}
            </strong>{" "}
            fact{profile.subjectFacts.length === 1 ? "" : "s"}
          </span>
          {profile.referencingFacts.length > 0 && (
            <span>
              <strong style={{ color: "#111" }}>
                {profile.referencingFacts.length}
              </strong>{" "}
              relationship{profile.referencingFacts.length === 1 ? "" : "s"}
            </span>
          )}
          <span>
            <strong style={{ color: "#111" }}>{profile.thoughts.length}</strong>{" "}
            thought{profile.thoughts.length === 1 ? "" : "s"}
          </span>
        </div>

        {/* Alternate matches */}
        {profile.alternateMatches.length > 0 && (
          <div
            style={{
              marginTop: 12,
              padding: "8px 12px",
              borderRadius: 6,
              background: "#f8f9fa",
              fontSize: 13,
              color: "#555",
              display: "flex",
              gap: 8,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <span>Other matches for this name:</span>
            {profile.alternateMatches.map((alt) => (
              <button
                key={alt.id}
                type="button"
                onClick={() => onSelectEntity(alt.id)}
                style={{
                  padding: "2px 8px",
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                {alt.canonicalName} ({alt.kind})
              </button>
            ))}
          </div>
        )}

        {/* Status / error banner */}
        {statusMessage && (
          <div
            style={{
              marginTop: 12,
              padding: "8px 12px",
              borderRadius: 6,
              background: "#e8f5e9",
              color: "#1b5e20",
              fontSize: 13,
            }}
          >
            {statusMessage}
          </div>
        )}
        {errorMessage && (
          <div
            style={{
              marginTop: 12,
              padding: "8px 12px",
              borderRadius: 6,
              background: "#ffebee",
              color: "#c62828",
              fontSize: 13,
            }}
          >
            {errorMessage}
          </div>
        )}

        {/* Inline Edit form */}
        {editing && entity && (
          <form
            onSubmit={handleSaveEdit}
            style={{
              marginTop: 16,
              paddingTop: 16,
              borderTop: "1px solid #eee",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div>
              <label
                style={{
                  display: "block",
                  fontSize: 12,
                  color: "#666",
                  marginBottom: 4,
                }}
              >
                Canonical name
              </label>
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: 8,
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  fontFamily: "inherit",
                }}
              />
            </div>
            <div>
              <label
                style={{
                  display: "block",
                  fontSize: 12,
                  color: "#666",
                  marginBottom: 4,
                }}
              >
                Aliases (comma-separated)
              </label>
              <input
                type="text"
                value={editAliases}
                onChange={(e) => setEditAliases(e.target.value)}
                placeholder="e.g. Odin, Odin B."
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: 8,
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  fontFamily: "inherit",
                }}
              />
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="submit"
                disabled={savingEdit || !editName.trim()}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "none",
                  background: "#333",
                  color: "#fff",
                  cursor: savingEdit ? "wait" : "pointer",
                  fontSize: 13,
                }}
              >
                {savingEdit ? "Saving..." : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 13,
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* Inline Merge panel */}
        {showMerge && entity && mergeCandidates.length > 0 && (
          <div
            style={{
              marginTop: 16,
              padding: 14,
              borderRadius: 6,
              background: "#fafafa",
              border: "1px solid #e0e0e0",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              Merge duplicate {entity.kind}
            </div>
            <div
              style={{
                display: "flex",
                gap: 8,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <select
                value={effectiveMergeOther?.id ?? ""}
                onChange={(e) => setMergeOtherId(e.target.value)}
                style={{
                  flex: 1,
                  minWidth: 200,
                  padding: 8,
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  background: "#fff",
                }}
              >
                {mergeCandidates.map(({ candidate, likelyDuplicate }) => (
                  <option key={candidate.id} value={candidate.id}>
                    {likelyDuplicate ? "★ " : ""}
                    {candidate.canonicalName} ({candidate.key}) —{" "}
                    {candidate.factCount} facts
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  setMergeDirection((prev) =>
                    prev === "absorb_other" ? "into_other" : "absorb_other",
                  )
                }
                style={{
                  padding: "7px 12px",
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                Swap direction
              </button>
            </div>
            {effectiveMergeOther && (
              <div style={{ fontSize: 13, color: "#555" }}>
                {mergeDirection === "absorb_other" ? (
                  <>
                    Keep <strong>{entity.canonicalName}</strong> and absorb{" "}
                    <strong>{effectiveMergeOther.canonicalName}</strong>. Moves
                    all facts and linked thoughts to{" "}
                    <strong>{entity.canonicalName}</strong>, adds{" "}
                    <em>{effectiveMergeOther.canonicalName}</em> as an alias,
                    and removes the duplicate record.
                  </>
                ) : (
                  <>
                    Keep <strong>{effectiveMergeOther.canonicalName}</strong>{" "}
                    and absorb <strong>{entity.canonicalName}</strong>. Moves
                    all facts and linked thoughts to{" "}
                    <strong>{effectiveMergeOther.canonicalName}</strong>, adds{" "}
                    <em>{entity.canonicalName}</em> as an alias, and removes{" "}
                    <strong>{entity.canonicalName}</strong>.
                  </>
                )}
              </div>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                disabled={merging || !effectiveMergeOther}
                onClick={handleMerge}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "none",
                  background: "#d32f2f",
                  color: "#fff",
                  cursor: merging ? "wait" : "pointer",
                  fontSize: 13,
                }}
              >
                {merging ? "Merging..." : "Confirm merge"}
              </button>
              <button
                type="button"
                onClick={() => setShowMerge(false)}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "1px solid #ddd",
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 13,
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Section 1: Structured Facts */}
      {entity && (
        <section style={{ marginBottom: 28 }}>
          <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>
            Facts about {entity.canonicalName}
          </h3>
          {profile.subjectFacts.length === 0 ? (
            <p style={{ color: "#666", fontSize: 14, margin: 0 }}>
              No structured facts stored yet.
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {profile.subjectFacts.map((fact) => {
                const status = factStatusLabel(fact);
                const isHistorical = status !== "current";
                const valueEntity =
                  fact.value.type === "entity" ? fact.value.entity : null;
                return (
                  <div
                    key={fact.id}
                    style={{
                      border: "1px solid #e0e0e0",
                      borderRadius: 8,
                      padding: "12px 14px",
                      background: isHistorical ? "#fafafa" : "#fff",
                      opacity: isHistorical ? 0.72 : 1,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                        gap: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ fontSize: 15 }}>
                        <span
                          style={{
                            color: "#666",
                            fontSize: 13,
                            marginRight: 8,
                          }}
                        >
                          {formatPredicate(fact.predicate, fact.period)}:
                        </span>
                        {valueEntity ? (
                          <button
                            type="button"
                            onClick={() =>
                              onSelectEntity(valueEntity.id as Id<"entities">)
                            }
                            style={{
                              padding: 0,
                              border: "none",
                              background: "none",
                              color: "#0070f3",
                              fontWeight: 600,
                              fontSize: 15,
                              cursor: "pointer",
                              fontFamily: "inherit",
                              textDecoration: "underline",
                            }}
                          >
                            {valueEntity.name}
                          </button>
                        ) : (
                          <strong>{formatFactValue(fact.value)}</strong>
                        )}
                      </div>
                      <span style={{ fontSize: 12, color: "#999" }}>
                        {new Date(fact.createdAt).toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        gap: 8,
                        flexWrap: "wrap",
                        marginTop: 6,
                        fontSize: 12,
                        color: "#666",
                      }}
                    >
                      {fact.isCore && (
                        <span
                          style={{
                            padding: "1px 6px",
                            borderRadius: 4,
                            background: "#e3f2fd",
                            color: "#1565c0",
                          }}
                        >
                          core
                        </span>
                      )}
                      {isHistorical && (
                        <span
                          style={{
                            padding: "1px 6px",
                            borderRadius: 4,
                            background: "#eeeeee",
                            color: "#666",
                          }}
                        >
                          {status}
                        </span>
                      )}
                      {fact.domains?.map((domain) => (
                        <span
                          key={domain}
                          style={{
                            padding: "1px 6px",
                            borderRadius: 4,
                            background: "#f5f5f5",
                            color: "#555",
                          }}
                        >
                          {domain}
                        </span>
                      ))}
                      {fact.validFrom !== undefined && (
                        <span>
                          from {new Date(fact.validFrom).toLocaleDateString()}
                        </span>
                      )}
                      {fact.validTo !== undefined && (
                        <span>
                          until {new Date(fact.validTo).toLocaleDateString()}
                        </span>
                      )}
                      {fact.changeReason && (
                        <span style={{ fontStyle: "italic" }}>
                          ({fact.changeReason})
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Section 2: Relationships / Referenced by other entities */}
      {profile.referencingFacts.length > 0 && (
        <section style={{ marginBottom: 28 }}>
          <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>
            Relationships &amp; References
          </h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {profile.referencingFacts.map((fact) => {
              const status = factStatusLabel(fact);
              const isHistorical = status !== "current";
              return (
                <div
                  key={fact.id}
                  style={{
                    border: "1px solid #e0e0e0",
                    borderRadius: 8,
                    padding: "12px 14px",
                    background: isHistorical ? "#fafafa" : "#fff",
                    opacity: isHistorical ? 0.72 : 1,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ fontSize: 14 }}>
                    {fact.subject ? (
                      <button
                        type="button"
                        onClick={() =>
                          onSelectEntity(fact.subject!.id as Id<"entities">)
                        }
                        style={{
                          padding: 0,
                          border: "none",
                          background: "none",
                          color: "#0070f3",
                          fontWeight: 600,
                          fontSize: 14,
                          cursor: "pointer",
                          fontFamily: "inherit",
                          textDecoration: "underline",
                        }}
                      >
                        {fact.subject.name}
                      </button>
                    ) : (
                      <strong>Unknown</strong>
                    )}{" "}
                    <span style={{ color: "#666" }}>
                      — {formatPredicate(fact.predicate, fact.period)}:
                    </span>{" "}
                    <span>{entity?.canonicalName ?? profile.lookupName}</span>
                    {isHistorical && (
                      <span
                        style={{
                          marginLeft: 8,
                          padding: "1px 6px",
                          borderRadius: 4,
                          fontSize: 11,
                          background: "#eeeeee",
                          color: "#666",
                        }}
                      >
                        {status}
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: 12, color: "#999" }}>
                    {new Date(fact.createdAt).toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                    })}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 3: Connected Thoughts & Notes */}
      <section>
        <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>
          Thoughts &amp; Notes ({profile.thoughts.length})
        </h3>
        {profile.thoughts.length === 0 ? (
          <p style={{ color: "#666", fontSize: 14, margin: 0 }}>
            No thoughts linked to or mentioning{" "}
            {entity ? entity.canonicalName : profile.lookupName}.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {profile.thoughts.map((thought) => (
              <ThoughtCard
                key={thought._id}
                thought={thought}
                matchReason={thought.matchReason}
                onSelectPerson={onSelectName}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
