import { Task, Project, User } from '@/api/entities';
import { InvokeLLM, Core } from '@/api/integrations';
import { base44 } from '@/api/base44Client';
import { createClient as supa } from '@supabase/supabase-js';
const supabase = supa('u', 'k');

export default function Tasks({ name }) {
  const load = async () => {
    const me = await User.me();                                   // auth.me via alias
    const page = await Task.list({ limit: 20, sort: '-created_date' }); // list + cursorPage
    const open = await Task.filter({ status: 'open' }, '-priority', 10); // filter (array form)
    await Project?.create({ title: 'x' });                        // optional chaining
    await base44.entities[name].delete('id');                     // dynamic name
    await base44.entities.User.filter({ role: 'admin' });         // User entity
    const txt = await InvokeLLM({ prompt: 'hi' });
    await Core.UploadFile({ file: null });
    await base44.functions.invoke('notify', { to: me.email });
    const unsub = base44.entities.Task.subscribe(() => {});
    await supabase.functions.invoke('not-base44');               // other SDK: must not count
    // base44.entities.Task.bulkCreate([])  <- comment, must not count
    return [page, open, txt, unsub, 'base44.entities.Task.updateMany'];
  };
  return <button onClick={load}>{`/api/apps/public/prod/public-settings/by-id/x`}</button>;
}
