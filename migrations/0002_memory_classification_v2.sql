-- SADEEQI AI: classified long-term memory metadata.
-- Safe additive migration: existing rows are retained; ambiguous rows stay unclassified.
alter table public.sadeeqi_memories
  add column if not exists memory_type text not null default 'unclassified',
  add column if not exists category text not null default 'other',
  add column if not exists importance smallint not null default 3,
  add column if not exists confidence numeric(3,2) not null default 0.50,
  add column if not exists source text not null default 'legacy',
  add column if not exists expires_at timestamptz,
  add column if not exists reviewed_at timestamptz;

do $memory_migration$
begin
  if not exists (select 1 from pg_constraint where conname = 'sadeeqi_memories_memory_type_check') then
    alter table public.sadeeqi_memories add constraint sadeeqi_memories_memory_type_check
      check (memory_type in ('permanent', 'temporary', 'unclassified'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sadeeqi_memories_category_check') then
    alter table public.sadeeqi_memories add constraint sadeeqi_memories_category_check
      check (category in ('profile', 'preference', 'project', 'goal', 'decision', 'interest', 'communication', 'other'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sadeeqi_memories_importance_check') then
    alter table public.sadeeqi_memories add constraint sadeeqi_memories_importance_check
      check (importance between 1 and 5);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sadeeqi_memories_confidence_check') then
    alter table public.sadeeqi_memories add constraint sadeeqi_memories_confidence_check
      check (confidence >= 0 and confidence <= 1);
  end if;
end $memory_migration$;

-- Explicit test keys/codes and saved test prompts are marked temporary, not deleted.
update public.sadeeqi_memories
set memory_type = 'temporary',
    category = 'other',
    importance = 1,
    confidence = 1,
    source = 'legacy_test',
    expires_at = coalesce(expires_at, updated_at + interval '30 days')
where memory_key ~* '(test|اختبار|تجربة|^معلومة:)'
   or memory_value ~* '(SADEEQI-(CHAT|MEMORY|TEST)-[A-Z0-9-]+|AZAM-[0-9]{4}|MEM-[0-9]{3,}|اختبار اتصال|رمز الاختبار|كلمة الاختبار)';

-- Only well-known, unambiguous preference/profile keys are promoted automatically.
update public.sadeeqi_memories
set memory_type = 'permanent',
    category = case
      when memory_key in ('اسم المستخدم') then 'profile'
      when memory_key in ('language_preference', 'desired_language', 'desired_tone') then 'communication'
      when memory_key in ('interest_in_technical_assistance', 'information_seeking') then 'interest'
      when memory_key = 'preferred_role' then 'preference'
      else 'other'
    end,
    importance = case when memory_key = 'اسم المستخدم' then 5 else 3 end,
    confidence = 0.95,
    source = 'legacy_reviewed'
where memory_type = 'unclassified'
  and memory_key in (
    'اسم المستخدم', 'language_preference', 'desired_language', 'desired_tone',
    'interest_in_technical_assistance', 'information_seeking', 'preferred_role'
  );

create index if not exists sadeeqi_memories_owner_type_updated_idx
  on public.sadeeqi_memories (owner_id, memory_type, updated_at desc);

create index if not exists sadeeqi_memories_temporary_expiry_idx
  on public.sadeeqi_memories (expires_at)
  where memory_type = 'temporary' and expires_at is not null;
