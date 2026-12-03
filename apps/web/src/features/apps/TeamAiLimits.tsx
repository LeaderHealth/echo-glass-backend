/**
 * How far AI may go for each role (core assistants.ts AiLimit), for owners and admins: under Settings
 * → AI assistants, and from the permission menu in Crewtavo's own chat. Each change saves as it's
 * picked. People choose up to it, in a chat or for Claude or ChatGPT they connect; the API and the
 * database hold them to it (routes/assistant.ts, the assistant_role_limits migration).
 */
import { AI_LIMITED_ROLES, AI_LIMITS, aiLimitFor, type AiLimit } from "@crewtavo/core/assistants";
import { ROLE_LABELS, type Role } from "@crewtavo/core/roles";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Select } from "@/components/ui/Select";
import { supabase, unwrap } from "@/lib/api";
import { loadSettings } from "@/lib/companySettings";
import { useSession } from "@/lib/session";
import { kit, Row } from "./PanelKit";

export const LIMIT_WORDS: Record<AiLimit, { label: string; about: string }> = {
  off: { label: "Off", about: "No AI, here or through Claude or ChatGPT" },
  read: { label: "Look only", about: "Asks and looks things up. Changes nothing" },
  ask: { label: "Ask first", about: "Every change waits for their OK" },
  changes: { label: "Make changes", about: "Changes things, but money and deleting wait for their OK" },
  full: { label: "Full access", about: "Anything their role allows" },
};

type Assistants = { enabled?: boolean; read_only?: boolean; roles?: Partial<Record<Role, AiLimit>> };

export function TeamAiLimits() {
  const session = useSession();
  const queryClient = useQueryClient();
  const { company } = session;
  const assistants = ((company.settings ?? {}) as { assistants?: Assistants }).assistants ?? {};
  const everyone = assistants.enabled === false ? "AI is off for everyone right now" : assistants.read_only ? "AI only looks things up for everyone right now" : null;
  const save = useMutation({
    scope: { id: `settings:${company.id}` },
    mutationFn: async ({ role, limit }: { role: Role; limit: AiLimit }) => {
      const s = await loadSettings(company.id);
      const was = (s.assistants ?? {}) as Assistants;
      unwrap(await supabase().from("companies").update({ settings: { ...s, assistants: { ...was, roles: { ...was.roles, [role]: limit } } } as never }).eq("id", company.id));
    },
    onSuccess: async () => {
      await session.refresh();
      // The chat's own menu shows the new limit for anyone whose role it was.
      queryClient.invalidateQueries({ queryKey: ["assistant", company.id, "options"] });
    },
  });

  return (
    <div className={kit.rows}>
      {AI_LIMITED_ROLES.map((role) => {
        // What was just picked shows while it saves.
        const limit = save.isPending && save.variables.role === role ? save.variables.limit : aiLimitFor(assistants, role);
        return (
          <Row
            key={role}
            title={ROLE_LABELS[role]}
            sub={everyone ?? LIMIT_WORDS[limit].about}
            off={Boolean(everyone)}
            end={
              <Select
                className="select input-sm"
                value={limit}
                disabled={Boolean(everyone) || save.isPending}
                aria-label={`What ${ROLE_LABELS[role]} can do with AI`}
                onChange={(e) => save.mutate({ role, limit: e.target.value as AiLimit })}
              >
                {AI_LIMITS.map((l) => (
                  <option key={l} value={l}>{LIMIT_WORDS[l].label}</option>
                ))}
              </Select>
            }
          />
        );
      })}
    </div>
  );
}

/** What the limits mean beyond Crewtavo's own chat, under the list. */
export const TEAM_LIMITS_NOTE =
  "Owners are never limited, and a custom role follows its level. Claude or ChatGPT connected from outside follow these too, but can't wait for an OK: there, Ask first only looks things up, and Make changes leaves money and deleting alone.";
