import { useGT } from "gt-react";
import { BotIcon, ListTodoIcon } from "lucide-react";
import { Button } from "../ui/button";
import { toggleAgenda, toggleAssistant, useAgenda } from "./agendaStore";
import { Tip } from "./Tip";

export function AgendaButton() {
  const gt = useGT();
  const open = useAgenda((s) => s.open && !s.assistant);
  const assistant = useAgenda((s) => s.open && s.assistant);
  return (
    <>
      <Tip label={gt`Assistant`}>
        <Button
          size="icon-sm"
          variant={assistant ? "secondary" : "ghost"}
          aria-label={gt`Assistant`}
          aria-pressed={assistant}
          aria-expanded={assistant}
          onClick={(event) => toggleAssistant(event.currentTarget)}
        >
          <BotIcon />
        </Button>
      </Tip>
      <Tip label={gt`Agenda`}>
        <Button
          size="icon-sm"
          variant={open ? "secondary" : "ghost"}
          aria-label={gt`Agenda`}
          aria-pressed={open}
          aria-expanded={open}
          onClick={(event) => toggleAgenda(event.currentTarget)}
        >
          <ListTodoIcon />
        </Button>
      </Tip>
    </>
  );
}
