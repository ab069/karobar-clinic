-- Doctors are staff. This holds what only a clinic needs to know about one.
create table doctors (
  staff_id       uuid primary key references staff (id),
  speciality     text not null default '',
  fee            bigint not null check (fee >= 0),
  follow_up_fee  bigint not null check (follow_up_fee >= 0),
  follow_up_days int not null check (follow_up_days between 0 and 365) -- 0 means every visit is charged in full
);

-- Services, tests and medicines are core items. This says which is which.
create table item_kinds (
  item_id uuid primary key references items (id),
  kind    text not null check (kind in ('service', 'test', 'medicine'))
);

-- Every patient is a core customer, so bills, accounts and advances work. Nothing medical is kept here.
create table patients (
  id              uuid primary key references customers (id),
  number          bigint generated always as identity unique,
  sex             text not null check (sex in ('male', 'female', 'other')),
  birth_year      int not null check (birth_year between 1880 and 2200), -- from the birth date, or from an approximate age
  birth_date      date check (extract(year from birth_date) = birth_year),
  emergency_name  text not null default '',
  emergency_phone text not null default '',
  created_by      uuid not null references staff (id),
  created_at      timestamptz not null default now()
);
-- The core lets a manager remove a customer. A patient who was removed could not be found, treated or billed.
create function patients_stay() returns trigger language plpgsql as $$
begin
  if exists (select from patients where id = new.id) then
    raise exception 'This is a patient, so they can''t be removed. Their record and their bill must stay easy to find.' using errcode = 'KB409';
  end if;
  return new;
end $$;
create trigger patients_stay before update of active on customers for each row when (old.active and not new.active) execute function patients_stay();

-- One person's number written as 0300 1234567, +92 300 1234567 or 923001234567.
create function phone_key(phone text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(phone, '\D', '', 'g'), '^(0092|92|0)', '')
$$;

-- What to know before treating someone. The newest row is the current one, so a removed allergy can always be traced.
create table medical_facts (
  id          uuid primary key,
  position    bigint generated always as identity,
  patient_id  uuid not null references patients (id),
  blood_group text not null default '' check (blood_group in ('', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-')),
  allergies   text not null default '',
  conditions  text not null default '',
  staff_id    uuid not null references staff (id),
  staff_name  text not null, -- as it was then, here and below: a new name must not rewrite old entries
  at          timestamptz not null default now()
);
create index on medical_facts (patient_id, position desc);

-- ---- Appointments and the queue. Nothing medical is kept here either.

create table token_counters (
  doctor_id uuid not null references doctors (staff_id),
  day       date not null,
  last      int not null default 0,
  primary key (doctor_id, day)
);
create table appointments (
  id          uuid primary key, -- made by the browser, so a retry can't book twice
  branch_id   uuid not null references branches (id),
  patient_id  uuid not null references patients (id),
  doctor_id   uuid not null references doctors (staff_id),
  day         date not null,
  starts      time, -- empty for a walk-in
  token       int not null check (token > 0),
  state       text not null check (state in ('booked', 'waiting', 'with_doctor', 'done', 'cancelled', 'missed')),
  follow_up   boolean not null default false, -- decided when the patient arrives
  arrived_at  timestamptz,
  called_at   timestamptz,
  -- Called but not there: they keep a place behind everyone who was waiting at that moment, and ahead of whoever comes later.
  put_back_at  timestamptz,
  behind_day   date,
  behind_token int,
  taken_by    uuid references staff (id), -- the doctor who carried on after the first one left the clinic
  taken_from  text not null default '',
  closed_at   timestamptz,
  created_by  uuid not null references staff (id),
  created_at  timestamptz not null default now(),
  unique (doctor_id, day, token),
  check ((state in ('done', 'cancelled')) = (closed_at is not null))
);
create unique index one_live_booking on appointments (patient_id, doctor_id, day) where state in ('booked', 'waiting', 'with_doctor');
create index on appointments (branch_id, day);
create index on appointments (patient_id, day);
create index on appointments (branch_id, state) where state in ('waiting', 'with_doctor');

-- What the doctor writes. Apart from the appointment, so a list for reception can't show it by mistake.
create table visits (
  appointment_id uuid primary key references appointments (id),
  complaint      text not null default '',
  findings       text not null default '',
  diagnosis      text not null default '',
  advice         text not null default '',
  follow_up_on   date,
  prescription   jsonb not null default '[]' check (jsonb_typeof(prescription) = 'array'),
  version        int not null default 1, -- goes up with every save, so two people can't overwrite each other
  saved_by       uuid references staff (id),
  saved_at       timestamptz,
  finished_at    timestamptz,
  doctor_name    text, -- both as they were when the visit was finished
  speciality     text
);

-- A mistake on the sheet the patient took home. The first one stays as it was, and the newest correction is what gets printed.
create table prescription_corrections (
  id             uuid primary key,
  position       bigint generated always as identity,
  appointment_id uuid not null references visits (appointment_id),
  prescription   jsonb not null check (jsonb_typeof(prescription) = 'array'),
  advice         text not null,
  follow_up_on   date,
  staff_id       uuid not null references staff (id),
  staff_name     text not null,
  at             timestamptz not null default now()
);
create index on prescription_corrections (appointment_id);

-- ---- Beds and admissions

create table beds (
  id        uuid primary key default uuidv7(),
  branch_id uuid not null references branches (id),
  ward      text not null check (ward <> ''),
  name      text not null check (name <> ''),
  rate      bigint not null check (rate >= 0), -- for one day
  active    boolean not null default true,
  unique (branch_id, ward, name)
);
create table admissions (
  id            uuid primary key, -- made by the browser
  branch_id     uuid not null references branches (id),
  patient_id    uuid not null references patients (id),
  doctor_id     uuid not null references doctors (staff_id),
  reason        text not null default '',
  admitted_by   uuid not null references staff (id),
  admitted_at   timestamptz not null default now(),
  summary       text not null default '',
  discharged_by uuid references staff (id),
  discharged_at timestamptz,
  doctor_name     text, -- both as they were at discharge
  discharged_name text
);
create unique index one_admission_per_patient on admissions (patient_id) where discharged_at is null;
create index on admissions (branch_id, admitted_at);

create table bed_stays (
  id           uuid primary key default uuidv7(),
  admission_id uuid not null references admissions (id),
  bed_id       uuid not null references beds (id),
  rate         bigint not null, -- as it was when the patient got the bed
  -- The real time, because two moves of one patient may wait for each other and now() is when a transaction began.
  from_at      timestamptz not null default clock_timestamp(),
  to_at        timestamptz,
  ward         text, -- both as they were when the patient left the bed
  bed          text,
  check (to_at >= from_at)
);
create unique index one_patient_per_bed on bed_stays (bed_id) where to_at is null;
create unique index one_bed_per_admission on bed_stays (admission_id) where to_at is null;
create index on bed_stays (admission_id);

-- ---- Written during a visit or an admission

create table vitals (
  id             uuid primary key,
  position       bigint generated always as identity,
  appointment_id uuid references appointments (id),
  admission_id   uuid references admissions (id),
  temperature    int check (temperature between 800 and 1150), -- tenths of a degree Fahrenheit
  systolic       int check (systolic between 40 and 300),
  diastolic      int check (diastolic between 20 and 200),
  pulse          int check (pulse between 20 and 250),
  weight         int check (weight between 300 and 400000), -- grams
  oxygen         int check (oxygen between 40 and 100), -- percent
  staff_id       uuid not null references staff (id),
  staff_name     text not null,
  at             timestamptz not null default now(),
  check (num_nonnulls(appointment_id, admission_id) = 1),
  check (num_nonnulls(temperature, systolic, pulse, weight, oxygen) > 0),
  check ((systolic is null) = (diastolic is null) and (systolic is null or systolic > diastolic))
);
create index on vitals (appointment_id);
create index on vitals (admission_id);

-- Nursing notes, and corrections to a visit or an admission that is already closed.
create table notes (
  id             uuid primary key,
  position       bigint generated always as identity,
  appointment_id uuid references appointments (id),
  admission_id   uuid references admissions (id),
  text           text not null check (text <> ''),
  staff_id       uuid not null references staff (id),
  staff_name     text not null,
  at             timestamptz not null default now(),
  check (num_nonnulls(appointment_id, admission_id) = 1)
);
create index on notes (appointment_id);
create index on notes (admission_id);

-- ---- What there is to pay for. A line is billed once: the sale line it was billed on can be set, never changed.

create table charges (
  id             uuid primary key,
  position       bigint generated always as identity,
  branch_id      uuid not null references branches (id),
  patient_id     uuid not null references patients (id),
  appointment_id uuid references appointments (id),
  admission_id   uuid references admissions (id),
  stay_id        uuid references bed_stays (id),
  kind           text not null check (kind in ('consultation', 'item', 'bed')),
  item_id        uuid references items (id),
  name           text not null,
  unit           text not null default '',
  qty            bigint not null check (qty > 0),
  price          bigint not null check (price >= 0), -- as it was when added
  tax_rate       int not null default 0,
  added_by       uuid not null references staff (id),
  added_name     text not null,
  given          boolean not null default false, -- added by someone who treats the patient, so it belongs in the record too
  added_at       timestamptz not null default now(),
  cancelled_at   timestamptz,
  sale_line_id   uuid unique references sale_lines (id),
  refunded_at    timestamptz, -- all of it
  replaces       uuid unique references charges (id), -- the refunded line that this one bills again
  check (refunded_at is null or sale_line_id is not null),
  check (cancelled_at is null or sale_line_id is null),
  check ((kind = 'item') = (item_id is not null)),
  check ((kind = 'bed') = (stay_id is not null)),
  check (kind <> 'consultation' or appointment_id is not null)
);
create unique index one_fee_per_visit on charges (appointment_id) where kind = 'consultation' and cancelled_at is null and refunded_at is null;
create unique index one_line_per_stay on charges (stay_id) where cancelled_at is null and refunded_at is null;
create index on charges (patient_id);
create index on charges (appointment_id);
create index on charges (admission_id);

-- ---- Laboratory and imaging

create table tests (
  id             uuid primary key, -- made by the browser
  position       bigint generated always as identity,
  branch_id      uuid not null references branches (id),
  patient_id     uuid not null references patients (id),
  appointment_id uuid references appointments (id),
  admission_id   uuid references admissions (id),
  item_id        uuid not null references items (id),
  charge_id      uuid not null references charges (id),
  name           text not null,
  note           text not null default '', -- for the lab
  ordered_by     uuid not null references staff (id),
  ordered_name   text not null,
  ordered_at     timestamptz not null default now(),
  cancelled_at   timestamptz,
  cancelled_name text,
  cancel_reason  text, -- medical, so never in the activity log
  check (num_nonnulls(cancelled_at, cancelled_name, cancel_reason) in (0, 3)),
  check (num_nonnulls(appointment_id, admission_id) = 1)
);
create index on tests (branch_id, position desc);
create index on tests (appointment_id);
create index on tests (admission_id);

-- A corrected result is a new row, so what the doctor acted on is never lost.
create table test_results (
  id       uuid primary key,
  position bigint generated always as identity,
  test_id  uuid not null references tests (id),
  text     text not null check (text <> ''),
  staff_id uuid not null references staff (id),
  staff_name text not null,
  at       timestamptz not null default now()
);
create index on test_results (test_id);

-- ---- Who opened whose medical record, once an hour at most. No patient means the lab's list, once a day.

create table access_log (
  id         bigint generated always as identity primary key,
  staff_id   uuid not null references staff (id),
  staff_name text not null,
  role       text not null,
  patient_id uuid references patients (id),
  at         timestamptz not null default now(),
  hour       timestamptz not null default date_trunc('hour', now()),
  unique nulls not distinct (staff_id, patient_id, hour)
);
create index on access_log (at desc);
create index on access_log (patient_id);

-- ---- What must not change

-- Closes a row for good once any of the named columns has a value.
create function locked_once_set() returns trigger language plpgsql as $$
declare
  col text;
begin
  foreach col in array tg_argv loop
    if to_jsonb(old) ->> col is not null then
      raise exception '% is closed and can no longer be changed', tg_table_name;
    end if;
  end loop;
  return new;
end $$;
create trigger locked before update on appointments for each row execute function locked_once_set('closed_at');
create trigger locked before update on visits for each row execute function locked_once_set('finished_at');
create trigger locked before update on admissions for each row execute function locked_once_set('discharged_at');
create trigger locked before update on bed_stays for each row execute function locked_once_set('to_at');
-- A paid line can still be refunded, once.
create function charges_locked() returns trigger language plpgsql as $$
begin
  if old.refunded_at is not null or old.cancelled_at is not null
    or (old.sale_line_id is not null and to_jsonb(new) - 'refunded_at' <> to_jsonb(old) - 'refunded_at') then
    raise exception 'charges is closed and can no longer be changed';
  end if;
  return new;
end $$;
create trigger locked before update on charges for each row execute function charges_locked();
create trigger locked before update on tests for each row execute function locked_once_set('cancelled_at');

do $$
declare t text;
begin
  foreach t in array array['appointments', 'visits', 'admissions', 'bed_stays', 'charges', 'tests', 'patients'] loop
    execute format('create trigger never_deleted before delete or truncate on %I
      for each statement execute function forbid_change()', t);
  end loop;
  foreach t in array array['medical_facts', 'vitals', 'notes', 'test_results', 'access_log', 'prescription_corrections'] loop
    execute format('create trigger append_only before update or delete or truncate on %I
      for each statement execute function forbid_change()', t);
  end loop;
end $$;
