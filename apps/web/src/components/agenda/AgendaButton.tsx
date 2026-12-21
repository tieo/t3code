import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { BotIcon } from "lucide-react";
import { Tip } from "./Tip";
import { toggleAssistant, toggleAgenda, useAgenda } from "./agendaStore";

export function AgendaButton() {
  const gt = useGT();
  const open = useAgenda((s) => s.open && !s.assistant);
  const assistant = useAgenda((s) => s.assistant);
  return (
    <>
      <Tip label={gt`Assistant`}>
        <Button
          size="icon-sm"
          variant={assistant ? "secondary" : "ghost"}
          aria-label={gt`Assistant`}
          aria-expanded={assistant}
          onClick={(event) => toggleAssistant(event.currentTarget)}
        >
          <BotIcon />
        </Button>
      </Tip>
      <Button
        size="sm"
        variant={open ? "secondary" : "ghost"}
        aria-expanded={open}
        onClick={(event) => toggleAgenda(event.currentTarget)}
      >{gt`Agenda`}</Button>
    </>
  );
}
