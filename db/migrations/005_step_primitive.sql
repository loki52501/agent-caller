-- Which of the four primitives a step is: observe, reason, act or reinforce.
alter table steps add column if not exists primitive text check (primitive in ('observe', 'reason', 'act', 'reinforce'));
