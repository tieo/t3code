import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { toggleAgenda, useAgenda } from "./agendaStore";

export function AgendaButton() {
  const gt = useGT();
  const open = useAgenda((s) => s.open);
  return (
    <Button
      size="sm"
      variant={open ? "secondary" : "ghost"}
      aria-expanded={open}
      onClick={(event) => toggleAgenda(event.currentTarget)}
    >{gt`Agenda`}</Button>
  );
}
