import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");

function offsetDaysIso(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

interface CompanySeed {
  orgId: string;
  companyName: string;
  currency: string;
  thresholdCents: number;
  playbookMarkdown: string;
  suppliers: Array<{
    supplierId: string;
    name: string;
    leadTimeDays: number;
    paymentTerms: string;
    notes: string;
  }>;
  products: Array<{
    sku: string;
    name: string;
    category: string;
    supplierId: string;
    unitCostCents: number;
    reorderPoint: number;
    dailyUsageRate: number;
    unit: string;
  }>;
  batches: Array<{
    batchId: string;
    sku: string;
    qty: number;
    expiresInDays: number;
    bin: string;
  }>;
  po: {
    poId: string;
    supplierId: string;
    status: "pending_approval" | "sent";
    notes: string;
    expectedInDays: number;
    items: Array<{ sku: string; qty: number; unitCostCents: number }>;
  };
}

function buildSeeds(customOrgId?: string): CompanySeed[] {
  const crescent: CompanySeed = {
    orgId: customOrgId ?? "org_crescent_med",
    companyName: customOrgId
      ? "Crescent MedSupply Distributors (Demo)"
      : "Crescent MedSupply Distributors",
    currency: "USD",
    thresholdCents: 150000,
    playbookMarkdown: [
      "# Crescent MedSupply Reorder Playbook",
      "",
      "- **FEFO Dispatch Rule:** Always allocate and dispatch batches expiring soonest first; quarantine any sterile or cold-chain batch within 7 days of expiry for manager write-off review.",
      "- **Reorder Trigger:** Propose a replenishment PO whenever a SKU drops below its reorder point or has under 10 days of stock runway.",
      "- **Approval Threshold:** Any PO above $1,500 or with >5% unit cost variance above catalog baseline requires manager sign-off via `approve_purchase_order`.",
      "- **Primary Approvers:** Warehouse Operations Manager (owner/admin role).",
    ].join("\n"),
    suppliers: [
      {
        supplierId: "sup_medcore",
        name: "MedCore Labs Supply",
        leadTimeDays: 5,
        paymentTerms: "Net 30",
        notes: "Cold-chain deliveries arrive Tuesdays and Fridays before 10:00 AM.",
      },
      {
        supplierId: "sup_steripack",
        name: "SteriPack Logistics",
        leadTimeDays: 9,
        paymentTerms: "Net 45",
        notes: "Minimum order 50 boxes for nitrile gloves; volume rebate at 200 boxes.",
      },
    ],
    products: [
      {
        sku: "MED-AMOX-500",
        name: "Amoxicillin 500mg Capsules (Box/100)",
        category: "Antibiotics",
        supplierId: "sup_medcore",
        unitCostCents: 1850,
        reorderPoint: 80,
        dailyUsageRate: 12,
        unit: "boxes",
      },
      {
        sku: "MED-INS-10ML",
        name: "Insulin Glargine Vials 10ml",
        category: "Cold Chain",
        supplierId: "sup_medcore",
        unitCostCents: 4200,
        reorderPoint: 45,
        dailyUsageRate: 6,
        unit: "vials",
      },
      {
        sku: "MED-GLV-NITL",
        name: "Nitrile Exam Gloves Large (Case/10)",
        category: "Consumables",
        supplierId: "sup_steripack",
        unitCostCents: 6400,
        reorderPoint: 30,
        dailyUsageRate: 4,
        unit: "cases",
      },
      {
        sku: "MED-SAL-500",
        name: "Normal Saline IV Bags 500ml (Pack/20)",
        category: "IV Fluids",
        supplierId: "sup_medcore",
        unitCostCents: 2900,
        reorderPoint: 60,
        dailyUsageRate: 9,
        unit: "packs",
      },
    ],
    batches: [
      { batchId: "BAT-CM-001", sku: "MED-AMOX-500", qty: 24, expiresInDays: 8, bin: "A1-02" },
      { batchId: "BAT-CM-002", sku: "MED-AMOX-500", qty: 32, expiresInDays: 95, bin: "A1-03" },
      { batchId: "BAT-CM-003", sku: "MED-INS-10ML", qty: 14, expiresInDays: 5, bin: "COLD-01" },
      { batchId: "BAT-CM-004", sku: "MED-INS-10ML", qty: 18, expiresInDays: 60, bin: "COLD-02" },
      { batchId: "BAT-CM-005", sku: "MED-GLV-NITL", qty: 48, expiresInDays: 240, bin: "B3-10" },
      { batchId: "BAT-CM-006", sku: "MED-SAL-500", qty: 18, expiresInDays: -2, bin: "C2-04" },
      { batchId: "BAT-CM-007", sku: "MED-SAL-500", qty: 30, expiresInDays: 120, bin: "C2-05" },
    ],
    po: {
      poId: "PO-CM-2026-001",
      supplierId: "sup_medcore",
      status: "pending_approval",
      notes: "Urgent replenishment for Amoxicillin and Insulin cold-chain stock.",
      expectedInDays: 5,
      items: [
        { sku: "MED-AMOX-500", qty: 60, unitCostCents: 1980 },
        { sku: "MED-INS-10ML", qty: 40, unitCostCents: 4200 },
      ],
    },
  };

  if (customOrgId) {
    return [crescent];
  }

  const harbor: CompanySeed = {
    orgId: "org_harbor_fmcg",
    companyName: "Harbor Fresh Wholesale",
    currency: "USD",
    thresholdCents: 200000,
    playbookMarkdown: [
      "# Harbor Fresh Wholesale Reorder Playbook",
      "",
      "- **FEFO Perishables Rule:** Prioritize outbound picking for dairy and beverage lots expiring within 14 days; write off expired lots immediately with manager approval.",
      "- **Safety Stock:** Keep at least 7 days of runway for fast-moving grocery SKUs.",
      "- **Approval Rule:** All replenishment POs require branch manager review before dispatch to supplier.",
    ].join("\n"),
    suppliers: [
      {
        supplierId: "sup_valleydairy",
        name: "Valley Farms Dairy Co.",
        leadTimeDays: 3,
        paymentTerms: "Net 15",
        notes: "Chilled truck dock window is 06:00-09:00 daily.",
      },
      {
        supplierId: "sup_coastalpack",
        name: "Coastal Pantry Brands",
        leadTimeDays: 8,
        paymentTerms: "Net 30",
        notes: "Pallet orders receive 4% early-pay discount within 10 days.",
      },
    ],
    products: [
      {
        sku: "FMCG-MILK-1L",
        name: "UHT Whole Milk 1L (Carton/12)",
        category: "Dairy",
        supplierId: "sup_valleydairy",
        unitCostCents: 1400,
        reorderPoint: 120,
        dailyUsageRate: 22,
        unit: "cartons",
      },
      {
        sku: "FMCG-YOG-500",
        name: "Greek Yogurt 500g (Tray/12)",
        category: "Chilled Dairy",
        supplierId: "sup_valleydairy",
        unitCostCents: 2150,
        reorderPoint: 50,
        dailyUsageRate: 9,
        unit: "trays",
      },
      {
        sku: "FMCG-OLV-750",
        name: "Extra Virgin Olive Oil 750ml (Case/6)",
        category: "Pantry",
        supplierId: "sup_coastalpack",
        unitCostCents: 5200,
        reorderPoint: 35,
        dailyUsageRate: 3.5,
        unit: "cases",
      },
    ],
    batches: [
      { batchId: "BAT-HF-001", sku: "FMCG-MILK-1L", qty: 65, expiresInDays: 10, bin: "D1-01" },
      { batchId: "BAT-HF-002", sku: "FMCG-YOG-500", qty: 22, expiresInDays: 6, bin: "CHILL-04" },
      { batchId: "BAT-HF-003", sku: "FMCG-OLV-750", qty: 54, expiresInDays: 310, bin: "P2-08" },
    ],
    po: {
      poId: "PO-HF-2026-001",
      supplierId: "sup_valleydairy",
      status: "pending_approval",
      notes: "Weekly chilled dairy restock for weekend retail orders.",
      expectedInDays: 3,
      items: [
        { sku: "FMCG-MILK-1L", qty: 100, unitCostCents: 1400 },
        { sku: "FMCG-YOG-500", qty: 40, unitCostCents: 2250 },
      ],
    },
  };

  return [crescent, harbor];
}

async function seedCompany(client: Client, seed: CompanySeed): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      seed.orgId,
    ]);
    await client.query(
      `INSERT INTO public.tenants (org_id, company_name, currency, reorder_approval_threshold_cents, playbook_markdown)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET
         company_name = EXCLUDED.company_name,
         currency = EXCLUDED.currency,
         reorder_approval_threshold_cents = EXCLUDED.reorder_approval_threshold_cents,
         playbook_markdown = EXCLUDED.playbook_markdown`,
      [
        seed.orgId,
        seed.companyName,
        seed.currency,
        seed.thresholdCents,
        seed.playbookMarkdown,
      ],
    );

    for (const sup of seed.suppliers) {
      await client.query(
        `INSERT INTO public.suppliers (org_id, supplier_id, name, lead_time_days, payment_terms, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, supplier_id) DO UPDATE SET
           name = EXCLUDED.name,
           lead_time_days = EXCLUDED.lead_time_days,
           payment_terms = EXCLUDED.payment_terms,
           notes = EXCLUDED.notes`,
        [
          seed.orgId,
          sup.supplierId,
          sup.name,
          sup.leadTimeDays,
          sup.paymentTerms,
          sup.notes,
        ],
      );
    }

    for (const prod of seed.products) {
      await client.query(
        `INSERT INTO public.products (org_id, sku, name, category, default_supplier_id, unit_cost_cents, reorder_point, daily_usage_rate, unit)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (org_id, sku) DO UPDATE SET
           name = EXCLUDED.name,
           category = EXCLUDED.category,
           default_supplier_id = EXCLUDED.default_supplier_id,
           unit_cost_cents = EXCLUDED.unit_cost_cents,
           reorder_point = EXCLUDED.reorder_point,
           daily_usage_rate = EXCLUDED.daily_usage_rate,
           unit = EXCLUDED.unit`,
        [
          seed.orgId,
          prod.sku,
          prod.name,
          prod.category,
          prod.supplierId,
          prod.unitCostCents,
          prod.reorderPoint,
          prod.dailyUsageRate,
          prod.unit,
        ],
      );
    }

    for (const batch of seed.batches) {
      await client.query(
        `INSERT INTO public.stock_batches (org_id, batch_id, sku, quantity_on_hand, expires_on, warehouse_bin)
         VALUES ($1, $2, $3, $4, $5::date, $6)
         ON CONFLICT (org_id, batch_id) DO UPDATE SET
           quantity_on_hand = EXCLUDED.quantity_on_hand,
           expires_on = EXCLUDED.expires_on,
           warehouse_bin = EXCLUDED.warehouse_bin`,
        [
          seed.orgId,
          batch.batchId,
          batch.sku,
          batch.qty,
          offsetDaysIso(batch.expiresInDays),
          batch.bin,
        ],
      );
    }

    const totalCents = seed.po.items.reduce(
      (sum, item) => sum + item.qty * item.unitCostCents,
      0,
    );
    await client.query(
      `INSERT INTO public.purchase_orders (org_id, po_id, supplier_id, status, total_cents, created_by_user_id, notes, expected_delivery_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date)
       ON CONFLICT (org_id, po_id) DO NOTHING`,
      [
        seed.orgId,
        seed.po.poId,
        seed.po.supplierId,
        seed.po.status,
        totalCents,
        "seed_system",
        seed.po.notes,
        offsetDaysIso(seed.po.expectedInDays),
      ],
    );

    for (const item of seed.po.items) {
      await client.query(
        `INSERT INTO public.purchase_order_items (org_id, po_id, sku, quantity, unit_cost_cents)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, po_id, sku) DO NOTHING`,
        [seed.orgId, seed.po.poId, item.sku, item.qty, item.unitCostCents],
      );
    }

    await client.query("COMMIT");
    console.log(
      `Seeded ${seed.orgId} (${seed.companyName}): ${seed.products.length} SKUs, ${seed.batches.length} FEFO batches, 1 PO.`,
    );
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isProd = args.includes("--prod");
  const customOrgId = args.find((a) => !a.startsWith("--"));
  const urlVar = isProd ? "DATABASE_PROD_ADMIN_URL" : "DATABASE_STAGING_ADMIN_URL";
  const rawUrl = resolveEnvVar(urlVar, STEP_DIR);
  if (!rawUrl) {
    throw new Error(`Missing ${urlVar} in environment or .dev.vars.`);
  }
  const client = new Client({
    connectionString: normalizePostgresUrl(rawUrl, { direct: true }),
  });
  await client.connect();
  try {
    for (const seed of buildSeeds(customOrgId)) {
      await seedCompany(client, seed);
    }
  } finally {
    await client.end();
  }
}

await main();
