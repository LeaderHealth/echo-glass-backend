-- What Crewtavo's AI chat thought before an answer, shown folded under "Thought for 12s": the
-- reasoning summary the service gives (Claude's summarized thinking, OpenAI's reasoning summary) and
-- how long it thought, in milliseconds ({ text, ms }). Null for an answer it didn't think about first.
alter table public.assistant_messages add column thought jsonb;

notify pgrst, 'reload schema';
