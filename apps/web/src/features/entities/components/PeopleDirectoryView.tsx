"use client";

import { api } from "@repo/db/convex/_generated/api";
import type { Id } from "@repo/db/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";

import {
  type DirectoryEntity,
  duplicateLabels,
  type EntityKind,
  matchesEntityQuery,
} from "../helpers";
import {
  EntityProfilePanel,
  type SelectedEntityTarget,
} from "./EntityProfilePanel";

type KindFilter = EntityKind | "all";

const KIND_FILTERS: Array<{ value: KindFilter; label: string }> = [
  { value: "person", label: "People" },
  { value: "all", label: "All" },
  { value: "organization", label: "Orgs" },
  { value: "project", label: "Projects" },
  { value: "place", label: "Places" },
  { value: "other", label: "Other" },
];

export function PeopleDirectoryView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlEntityId = searchParams.get("id");
  const urlName = searchParams.get("name");

  const [kindFilter, setKindFilter] = useState<KindFilter>("person");
  const [searchQuery, setSearchQuery] = useState("");
  const [duplicatesOnly, setDuplicatesOnly] = useState(false);

  const directory = useQuery(api.models.facts.public.listEntities, {});

  const entities: DirectoryEntity[] = useMemo(
    () =>
      (directory?.entities ?? []).map((e) => ({
        ...e,
        id: e.id as string,
      })),
    [directory?.entities],
  );

  const untrackedPeople = useMemo(
    () => directory?.untrackedPeople ?? [],
    [directory?.untrackedPeople],
  );

  const countsByKind = useMemo(() => {
    const counts: Record<KindFilter, number> = {
      all: entities.length,
      person: 0,
      organization: 0,
      project: 0,
      place: 0,
      other: 0,
    };
    for (const entity of entities) {
      counts[entity.kind] += 1;
    }
    return counts;
  }, [entities]);

  const duplicates = useMemo(() => duplicateLabels(entities), [entities]);
  const filteredEntities = useMemo(() => {
    return entities.filter((entity) => {
      if (duplicatesOnly && !duplicates.has(entity.id)) return false;
      if (kindFilter !== "all" && entity.kind !== kindFilter) return false;
      return matchesEntityQuery(entity, searchQuery);
    });
  }, [entities, kindFilter, searchQuery, duplicates, duplicatesOnly]);

  const filteredUntracked = useMemo(() => {
    if (duplicatesOnly || (kindFilter !== "person" && kindFilter !== "all"))
      return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return untrackedPeople;
    return untrackedPeople.filter((person) =>
      person.name.toLowerCase().includes(q),
    );
  }, [untrackedPeople, kindFilter, searchQuery, duplicatesOnly]);

  const selectEntity = (id: Id<"entities">) => {
    router.replace(`/people?id=${encodeURIComponent(id)}`, { scroll: false });
  };

  const selectName = (name: string) => {
    router.replace(`/people?name=${encodeURIComponent(name)}`, {
      scroll: false,
    });
  };

  // Resolve active selection: explicit URL param wins, otherwise default to
  // the first person (or first entity / untracked person) once loaded.
  const selected: SelectedEntityTarget = useMemo(() => {
    if (urlEntityId) {
      return { type: "entity", id: urlEntityId as Id<"entities"> };
    }
    if (urlName) {
      return { type: "name", name: urlName };
    }
    const firstPerson = entities.find((e) => e.kind === "person");
    if (firstPerson) {
      return { type: "entity", id: firstPerson.id as Id<"entities"> };
    }
    if (entities[0]) {
      return { type: "entity", id: entities[0].id as Id<"entities"> };
    }
    if (untrackedPeople[0]) {
      return { type: "name", name: untrackedPeople[0].name };
    }
    return null;
  }, [urlEntityId, urlName, entities, untrackedPeople]);

  const trimmedQuery = searchQuery.trim();

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedQuery) return;
    if (filteredEntities.length === 1 && filteredEntities[0]) {
      selectEntity(filteredEntities[0].id as Id<"entities">);
    } else if (
      filteredEntities.length === 0 &&
      filteredUntracked.length === 1 &&
      filteredUntracked[0]
    ) {
      selectName(filteredUntracked[0].name);
    } else {
      selectName(trimmedQuery);
    }
  };

  return (
    <div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          marginBottom: 20,
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h1 style={{ margin: 0 }}>People &amp; Entities</h1>
          <p style={{ margin: "4px 0 0", fontSize: 14, color: "#666" }}>
            Everything your brain knows about a person, organization, or project
            — structured facts, relationships, and notes.
          </p>
        </div>
      </div>

      <div
        style={{
          display: "flex",
          gap: 24,
          alignItems: "flex-start",
          flexWrap: "wrap",
        }}
      >
        {/* Left Directory Sidebar */}
        <aside
          style={{
            flex: "0 1 320px",
            minWidth: 260,
            width: "100%",
          }}
        >
          <form onSubmit={handleSearchSubmit} style={{ marginBottom: 12 }}>
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search people or entities..."
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: "9px 12px",
                borderRadius: 6,
                border: "1px solid #ddd",
                fontSize: 14,
                fontFamily: "inherit",
              }}
            />
          </form>

          {/* Kind filter tabs */}
          <div
            style={{
              display: "flex",
              gap: 6,
              flexWrap: "wrap",
              marginBottom: 14,
            }}
          >
            {KIND_FILTERS.map((filter) => {
              const active = kindFilter === filter.value;
              const count = countsByKind[filter.value];
              if (
                filter.value !== "person" &&
                filter.value !== "all" &&
                count === 0
              ) {
                return null;
              }
              return (
                <button
                  key={filter.value}
                  type="button"
                  onClick={() => setKindFilter(filter.value)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 14,
                    border: "1px solid",
                    borderColor: active ? "#333" : "#e0e0e0",
                    background: active ? "#333" : "#fff",
                    color: active ? "#fff" : "#555",
                    fontSize: 12,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  {filter.label}
                  {directory !== undefined && (
                    <span
                      style={{
                        marginLeft: 5,
                        opacity: active ? 0.8 : 0.65,
                      }}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {(duplicates.size > 0 || duplicatesOnly) && (
            <div
              style={{
                padding: 12,
                marginBottom: 12,
                background: "#fff8e8",
                color: "#754606",
                borderRadius: 8,
                fontSize: 13,
              }}
            >
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  cursor: "pointer",
                  fontWeight: 600,
                }}
              >
                <input
                  type="checkbox"
                  checked={duplicatesOnly}
                  onChange={(event) => {
                    setDuplicatesOnly(event.target.checked);
                    if (event.target.checked) {
                      setKindFilter("all");
                      setSearchQuery("");
                    }
                  }}
                />
                Possible duplicates ({duplicates.size} profiles)
              </label>
              <div style={{ marginTop: 5, lineHeight: 1.4 }}>
                {duplicates.size
                  ? "Compare profiles before choosing Merge duplicate. A shared name can mean different people."
                  : "No more matches to review."}
              </div>
            </div>
          )}

          {/* Directory list */}
          {directory === undefined ? (
            <p style={{ color: "#666", fontSize: 14 }}>Loading directory...</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {filteredEntities.map((entity) => {
                const isSelected =
                  selected?.type === "entity" && selected.id === entity.id;
                const totalFacts =
                  entity.factCount + entity.referencingFactCount;
                const totalNotes =
                  entity.linkedThoughtCount + entity.mentionCount;
                return (
                  <button
                    key={entity.id}
                    type="button"
                    onClick={() => selectEntity(entity.id as Id<"entities">)}
                    style={{
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: 8,
                      border: "1px solid",
                      borderColor: isSelected ? "#333" : "#e6e6e6",
                      background: isSelected ? "#f5f5f5" : "#fff",
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <span
                        style={{
                          fontWeight: 600,
                          fontSize: 14,
                          color: "#111",
                        }}
                      >
                        {entity.canonicalName}
                      </span>
                      {kindFilter === "all" && (
                        <span
                          style={{
                            fontSize: 11,
                            color: "#777",
                            background: "#f0f0f0",
                            padding: "1px 6px",
                            borderRadius: 4,
                          }}
                        >
                          {entity.kind}
                        </span>
                      )}
                    </div>
                    {duplicates.has(entity.id) && (
                      <div
                        style={{
                          fontSize: 12,
                          color: "#855108",
                          marginTop: 4,
                          overflowWrap: "anywhere",
                        }}
                      >
                        Shared name: {duplicates.get(entity.id)}
                        {duplicatesOnly && <div>{entity.key}</div>}
                      </div>
                    )}
                    {entity.aliases.length > 0 && (
                      <div
                        style={{
                          fontSize: 12,
                          color: "#777",
                          marginTop: 2,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {entity.aliases.join(", ")}
                      </div>
                    )}
                    <div
                      style={{
                        fontSize: 12,
                        color: "#888",
                        marginTop: 4,
                      }}
                    >
                      {totalFacts} fact{totalFacts === 1 ? "" : "s"}
                      {totalNotes > 0
                        ? ` · ${totalNotes} note${totalNotes === 1 ? "" : "s"}`
                        : ""}
                    </div>
                  </button>
                );
              })}

              {filteredEntities.length === 0 &&
                filteredUntracked.length === 0 &&
                !trimmedQuery &&
                !duplicatesOnly && (
                  <p style={{ color: "#666", fontSize: 14, margin: "8px 0" }}>
                    No {kindFilter === "all" ? "entities" : `${kindFilter}s`}{" "}
                    tracked yet.
                  </p>
                )}

              {duplicatesOnly &&
                duplicates.size > 0 &&
                filteredEntities.length === 0 && (
                  <p style={{ color: "#666", fontSize: 14 }}>
                    No possible duplicates match these filters.
                  </p>
                )}

              {/* Untracked people mentioned in thoughts */}
              {filteredUntracked.length > 0 && (
                <>
                  <div
                    style={{
                      fontSize: 11,
                      textTransform: "uppercase",
                      letterSpacing: 1,
                      color: "#999",
                      marginTop: filteredEntities.length > 0 ? 14 : 4,
                      marginBottom: 4,
                    }}
                  >
                    Mentioned in recent thoughts
                  </div>
                  {filteredUntracked.map((person) => {
                    const isSelected =
                      selected?.type === "name" &&
                      selected.name.toLowerCase() === person.name.toLowerCase();
                    return (
                      <button
                        key={person.normalizedName}
                        type="button"
                        onClick={() => selectName(person.name)}
                        style={{
                          textAlign: "left",
                          padding: "9px 12px",
                          borderRadius: 8,
                          border: "1px solid",
                          borderColor: isSelected ? "#333" : "#ececec",
                          background: isSelected ? "#f5f5f5" : "#fafafa",
                          cursor: "pointer",
                          fontFamily: "inherit",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 14, color: "#333" }}>
                          {person.name}
                        </span>
                        <span style={{ fontSize: 12, color: "#888" }}>
                          {person.mentionCount}{" "}
                          {person.mentionCount === 1 ? "note" : "notes"}
                        </span>
                      </button>
                    );
                  })}
                </>
              )}

              {/* Arbitrary name lookup across full brain */}
              {trimmedQuery.length >= 2 && (
                <button
                  type="button"
                  onClick={() => selectName(trimmedQuery)}
                  style={{
                    marginTop: 8,
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: "1px dashed #bbb",
                    background: "#fff",
                    cursor: "pointer",
                    fontSize: 13,
                    color: "#0070f3",
                    fontFamily: "inherit",
                  }}
                >
                  Look up &ldquo;{trimmedQuery}&rdquo; across all thoughts →
                </button>
              )}
            </div>
          )}
        </aside>

        {/* Right Profile Detail Panel */}
        <section style={{ flex: "1 1 520px", minWidth: 280 }}>
          <EntityProfilePanel
            selected={selected}
            directoryEntities={entities}
            onSelectEntity={selectEntity}
            onSelectName={selectName}
          />
        </section>
      </div>
    </div>
  );
}
