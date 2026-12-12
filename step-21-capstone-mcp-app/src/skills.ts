import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import type { TenantTransactionRunner } from "./db";
import { SHARED_SKILL_FILES } from "./generated/skills";
import { getTenantConfig } from "./inventory";
import type { TenantContext } from "./tenant";

export const SKILLS_BASE_URI = "skill://stockroom-inv/";
export const WEEKLY_REORDER_SKILL_NAME = "weekly-reorder-review";
export const COMPANY_PLAYBOOK_SKILL_NAME = "company-reorder-playbook";

export function buildCompanyPlaybookSkillPath(orgId: string): string {
  return `tenants/${orgId}/${COMPANY_PLAYBOOK_SKILL_NAME}`;
}

export function buildCompanyPlaybookSkillUri(orgId: string): string {
  return `${SKILLS_BASE_URI}${buildCompanyPlaybookSkillPath(orgId)}/SKILL.md`;
}

function renderCompanyPlaybookSkillMarkdown(params: {
  companyName: string;
  currency: string;
  reorderApprovalThresholdCents: number;
  playbookMarkdown: string;
}): string {
  const thresholdDollars = (params.reorderApprovalThresholdCents / 100).toFixed(2);
  return [
    "---",
    `name: ${COMPANY_PLAYBOOK_SKILL_NAME}`,
    `description: "Company-specific inventory reorder rules and approval thresholds for ${params.companyName.replace(/"/g, "")}."`,
    "metadata:",
    '  version: "1.0.0"',
    '  scope: "tenant"',
    "---",
    "",
    `# ${params.companyName} — Reorder Playbook`,
    "",
    `- **Currency:** ${params.currency}`,
    `- **Manager Approval Threshold:** ${params.currency} ${thresholdDollars}`,
    "",
    params.playbookMarkdown.trim(),
    "",
  ].join("\n");
}

let sharedSkillCache: Promise<
  Array<{ skill: Skill; files: Record<string, string> }>
> | null = null;

async function getSharedSkillEntries(): Promise<
  Array<{ skill: Skill; files: Record<string, string> }>
> {
  if (!sharedSkillCache) {
    sharedSkillCache = (async () => {
      const out: Array<{ skill: Skill; files: Record<string, string> }> = [];
      for (const [skillPath, files] of Object.entries(SHARED_SKILL_FILES)) {
        const skill = await skillEntry(skillPath, files, {
          baseUri: SKILLS_BASE_URI,
        });
        out.push({ skill, files });
      }
      return out;
    })();
  }
  return sharedSkillCache;
}

export function createInventorySkillsExtension(
  ctx: TenantContext,
  runForTenant: TenantTransactionRunner,
): SkillsExtension {
  const tenantPath = buildCompanyPlaybookSkillPath(ctx.orgId);
  const tenantUri = buildCompanyPlaybookSkillUri(ctx.orgId);

  async function loadTenantEntry(): Promise<{ skill: Skill; markdown: string }> {
    const config = await runForTenant(
      ctx,
      (tx) => getTenantConfig(tx, ctx),
      "read_only",
    );
    const markdown = renderCompanyPlaybookSkillMarkdown(config);
    const skill = await skillEntry(
      tenantPath,
      { "SKILL.md": markdown },
      { baseUri: SKILLS_BASE_URI },
    );
    return { skill, markdown };
  }

  const source: SkillSource = {
    async list() {
      const [shared, tenant] = await Promise.all([
        getSharedSkillEntries(),
        loadTenantEntry(),
      ]);
      return {
        skills: [...shared.map((s) => s.skill), tenant.skill],
      };
    },
    async get(uri: string): Promise<Skill | undefined> {
      const shared = await getSharedSkillEntries();
      const found = shared.find((s) => s.skill.uri === uri);
      if (found) {
        return found.skill;
      }
      if (uri === tenantUri) {
        return (await loadTenantEntry()).skill;
      }
      return undefined;
    },
    async read(uri: string): Promise<SkillReadResult | undefined> {
      const shared = await getSharedSkillEntries();
      for (const s of shared) {
        const prefix = s.skill.uri.slice(0, -"SKILL.md".length);
        if (uri.startsWith(prefix)) {
          const rel = uri.slice(prefix.length);
          const content = Object.hasOwn(s.files, rel) ? s.files[rel] : undefined;
          if (content !== undefined) {
            return { text: content, mimeType: "text/markdown" };
          }
        }
      }
      if (uri === tenantUri) {
        return {
          text: (await loadTenantEntry()).markdown,
          mimeType: "text/markdown",
        };
      }
      return undefined;
    },
    async listResources() {
      const shared = await getSharedSkillEntries();
      const resources: Array<{
        uri: string;
        name: string;
        mimeType?: string;
      }> = [];
      for (const s of shared) {
        const prefix = s.skill.uri.slice(0, -"SKILL.md".length);
        const skillLabel = String(
          (s.skill as { name?: unknown }).name ?? WEEKLY_REORDER_SKILL_NAME,
        );
        for (const rel of Object.keys(s.files)) {
          resources.push({
            uri: `${prefix}${rel}`,
            name: `${skillLabel}/${rel}`,
            mimeType: "text/markdown",
          });
        }
      }
      resources.push({
        uri: tenantUri,
        name: `${COMPANY_PLAYBOOK_SKILL_NAME}/SKILL.md`,
        mimeType: "text/markdown",
      });
      return resources;
    },
  };

  return new SkillsExtension({
    source,
    baseUri: SKILLS_BASE_URI,
    cacheHint: {
      ttlMs: 0,
      cacheScope: "private",
    },
    strict: true,
  });
}
