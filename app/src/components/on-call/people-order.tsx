"use client";

import { ArrowDown, ArrowUp, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UserCell } from "@/components/ui/user-cell";
import type { Person, useOnCallPeople } from "@/hooks/use-on-call";

/** The people of a rotation in the order they take turns, and a picker that adds one. `detail` is a second line per person. */
export function PeopleOrder({ id, members, onChange, people, candidates, currentUserId, detail }: {
  /** Of the picker, for its label. */
  id: string;
  members: Person[];
  onChange: (members: Person[]) => void;
  people: ReturnType<typeof useOnCallPeople>;
  /** Who can be added; those on the list already are left out. */
  candidates: Person[];
  currentUserId?: string;
  detail?: (index: number) => string | undefined;
}) {
  const others = candidates.filter((person) => !members.some((member) => member.id === person.id));
  const label = (person: Person) => (person.id === currentUserId ? `${person.name} (you)` : person.name);
  const move = (index: number, by: number) => {
    const next = [...members];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    onChange(next);
  };
  return (
    <>
      {members.length > 0 && (
        <ol className="divide-y rounded-md border">
          {members.map((member, index) => (
            <li key={member.id} className="flex items-center gap-1 py-1.5 pl-3 pr-1.5">
              <span className="w-5 shrink-0 text-sm tabular-nums text-muted-foreground">{index + 1}</span>
              <div className="min-w-0 flex-1">
                <UserCell name={label(member)} userId={member.id} image={member.image} />
                {detail?.(index) && <p className="text-xs text-muted-foreground">{detail(index)}</p>}
              </div>
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Move ${member.name} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp className="h-4 w-4" /></Button>
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Move ${member.name} down`} disabled={index === members.length - 1} onClick={() => move(index, 1)}><ArrowDown className="h-4 w-4" /></Button>
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Remove ${member.name}`} onClick={() => onChange(members.filter((person) => person.id !== member.id))}><X className="h-4 w-4" /></Button>
            </li>
          ))}
        </ol>
      )}
      {/* Always empty: picking someone adds them to the list above. */}
      <Select value="" onValueChange={(picked) => { const person = others.find((p) => p.id === picked); if (person) onChange([...members, person]); }} disabled={others.length === 0}>
        <SelectTrigger id={id} className="w-full"><SelectValue placeholder={people.isLoading ? "Loading people..." : people.error ? "People could not be loaded" : others.length ? "Add a person" : "Everyone who can be on call is on the list"} /></SelectTrigger>
        <SelectContent>{others.map((person) => <SelectItem key={person.id} value={person.id}>{label(person)}</SelectItem>)}</SelectContent>
      </Select>
    </>
  );
}
