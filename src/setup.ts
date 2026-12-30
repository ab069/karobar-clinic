import type { FastifyInstance } from "fastify";
import { can, formatDecimal } from "karobar-core/shared";
import { AppError, audit, createItem, type Db, idParam, money, notFound, updateItem } from "karobar-core/server";
import { z } from "zod";
import { changes, text } from "./common.ts";
import { type Bed, type Doctor, itemKinds, type Service, type ServiceKind } from "./shared.ts";

/** Doctors' fees, beds, and which items are services, tests or medicines. */
export function setupRoutes(app: FastifyInstance, sql: Db): void {
  /** Doctors a patient can see. With `all`, for whoever sets the fees, also those who have none yet or have left. */
  app.get("/api/doctors", { config: { permission: "queue.read" } }, async (req) => {
    const { all } = z.object({ all: z.literal("1").optional() }).parse(req.query);
    return sql<Doctor[]>`select f.id, f.name, coalesce(d.speciality, '') as speciality, coalesce(d.fee, 0) as fee,
        coalesce(d.follow_up_fee, 0) as follow_up_fee, coalesce(d.follow_up_days, 0) as follow_up_days
      from staff f left join doctors d on d.staff_id = f.id
      where f.role = 'doctor' ${all && can(req.me, "staff.write") ? sql`` : sql`and d.staff_id is not null and f.active and f.branch_id = ${req.me.branchId}`} order by f.name`;
  });

  /** Only what is sent changes, here and for beds, so a form that was open a while can't undo a colleague's change. */
  app.patch("/api/doctors/:id", { config: { permission: "staff.write" } }, async (req) => {
    const { id: staffId } = idParam.parse(req.params);
    const body = z.object({ speciality: text(80), fee: money, followUpFee: money, followUpDays: z.int().min(0).max(365) }).partial().parse(req.body);
    return sql.begin(async (tx) => {
      const [staff] = await tx<{ name: string }[]>`select name from staff where id = ${staffId} and role = 'doctor' for share`;
      if (!staff) throw notFound("Doctor");
      type Fees = Required<typeof body>;
      const read = async () => (await tx<Fees[]>`select speciality, fee, follow_up_fee, follow_up_days from doctors where staff_id = ${staffId} for update`)[0];
      const was = await read();
      await tx`insert into doctors ${tx({ staffId, speciality: "", fee: 0, followUpFee: 0, followUpDays: 0, ...body })} on conflict (staff_id) do ${Object.keys(body).length > 0 ? tx`update set ${tx(body)}` : tx`nothing`}`;
      const now = (await read())!;
      const shown = (d: Fees) => ({ speciality: d.speciality, fee: formatDecimal(d.fee, 2), followUpFee: formatDecimal(d.followUpFee, 2), followUpDays: d.followUpDays });
      await audit(tx, req.me.id, "doctor.update", staffId, { name: staff.name, ...changes(was ? shown(was) : {}, shown(now)) });
      return now;
    });
  });

  // ---- Beds

  app.get("/api/beds", { config: { permission: "beds.read" } }, async (req) => sql<Bed[]>`
    select id, ward, name, rate, active from beds where branch_id = ${req.me.branchId} order by ward, length(name), name`);

  const bed = z.object({ ward: text(60).min(1), name: text(40).min(1), rate: money });
  app.post("/api/beds", { config: { permission: "settings.write" } }, async (req, reply) => {
    const body = bed.parse(req.body);
    const created = await sql.begin(async (tx) => {
      const [row] = await tx<Bed[]>`insert into beds ${tx({ ...body, branchId: req.me.branchId })} returning id, ward, name, rate, active`;
      await audit(tx, req.me.id, "bed.create", row!.id, { ward: body.ward, name: body.name, dailyRate: formatDecimal(body.rate, 2) });
      return row;
    });
    return reply.code(201).send(created);
  });

  app.patch("/api/beds/:id", { config: { permission: "settings.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = bed.extend({ active: z.boolean() }).partial().refine((b) => Object.keys(b).length > 0, "Nothing to change").parse(req.body);
    return sql.begin(async (tx) => {
      const [was] = await tx<Bed[]>`select ward, name, rate, active from beds where id = ${id} and branch_id = ${req.me.branchId} for update`;
      if (!was) throw notFound("Bed");
      const [busy] = await tx`select 1 from bed_stays where bed_id = ${id} and to_at is null`;
      if (busy && body.active === false) throw new AppError(409, "bed_taken", "Someone is in this bed. Move them first.");
      const [after] = await tx<Bed[]>`update beds set ${tx(body)} where id = ${id} returning id, ward, name, rate, active`;
      const shown = (b: Omit<Bed, "id">) => ({ dailyRate: formatDecimal(b.rate, 2), active: b.active });
      await audit(tx, req.me.id, "bed.update", id, { ward: after!.ward, name: after!.name, ...changes(shown(was), shown(after!)) });
      return after;
    });
  });

  // ---- Services, tests and medicines: a core item, plus which of the three it is

  app.get("/api/services", { config: { permission: "items.read" } }, async () => sql<Service[]>`
    select i.id, i.name, i.alias, i.unit, i.price, i.active, coalesce(k.kind, 'unsorted') as kind
    from items i left join item_kinds k on k.item_id = i.id order by i.name`);

  const kindOf = z.object({ kind: z.enum(itemKinds) });
  app.post("/api/services", { config: { permission: "items.write" } }, async (req, reply) => {
    const { kind } = kindOf.parse(req.body);
    const item = await sql.begin(async (tx) => {
      const created = await createItem(tx, req.me, req.body);
      await tx`insert into item_kinds ${tx({ itemId: created.id, kind })}`;
      return created;
    });
    return reply.code(201).send(item);
  });
  /** Says what many imported items are at once. Leaves alone what someone has already sorted. */
  app.post("/api/services/sort", { config: { permission: "items.write" } }, async (req) => {
    const { kind, itemIds } = kindOf.extend({ itemIds: z.array(z.uuid()).min(1).max(5_000) }).parse(req.body);
    const sorted = await sql`insert into item_kinds select id, ${kind} from items where id = any(${itemIds}::uuid[]) order by id on conflict (item_id) do nothing returning item_id`;
    return { sorted: sorted.length };
  });
  app.patch("/api/services/:id", { config: { permission: "items.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { kind } = kindOf.partial().parse(req.body);
    return sql.begin(async (tx) => {
      const item = await updateItem(tx, req.me, id, req.body);
      const [was] = await tx<{ kind: ServiceKind }[]>`select kind from item_kinds where item_id = ${id}`;
      if (kind && kind !== was?.kind) {
        await tx`insert into item_kinds ${tx({ itemId: id, kind })} on conflict (item_id) do update set kind = ${kind}`;
        await audit(tx, req.me.id, "service.kind", id, { name: item.name, from: { kind: was?.kind ?? "unsorted" }, to: { kind } });
      }
      return can(req.me, "items.cost") ? item : { ...item, cost: undefined };
    });
  });
}
