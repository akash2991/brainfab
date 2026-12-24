"""Optional PTY smoke: python3 scripts/orchestrator-updates-tui-test.py (Pi 1.10+).

Uses only temporary session/record files and a loopback-only fixture model.
Does not invoke Herdr or Sheprd, read the real owner record, or approve anything.
"""
import fcntl
import json
import os
import pathlib
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
import uuid

root = pathlib.Path(__file__).resolve().parents[1]
scripts = root/'skills/orchestrator/scripts'
with tempfile.TemporaryDirectory(prefix='fac-73-tui-') as tmp:
    tmp = pathlib.Path(tmp).resolve()
    sid = str(uuid.uuid4()); session = tmp/'fixture.jsonl'; db = tmp/'orchestrator.db'
    at = '2026-12-20T00:00:00.000Z'
    msg = {'role':'assistant','content':[{'type':'text','text':'Fixture existing orchestrator chat'}], 'api':'openai-completions','provider':'fixture','model':'fixture', 'usage':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0,'totalTokens':0,'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0,'total':0}},'stopReason':'stop','timestamp':int(time.time()*1000)}
    session.write_text(''.join(json.dumps(x)+'\n' for x in [{'type':'session','version':3,'id':sid,'timestamp':at,'cwd':str(tmp)}, {'type':'message','id':'a1111111','parentId':None,'timestamp':at,'message':msg}]))
    env = {**{k:v for k,v in os.environ.items() if not k.startswith(('PI_','ORCHESTRATOR_','HERDR_'))}, 'PI_CODING_AGENT_DIR':str(tmp/'agent'), 'HERDR_PANE_ID':'fixture-pane', 'TERM':'xterm-256color', 'FIXTURE':str(tmp)}
    (tmp/'agent').mkdir(); (tmp/'agent'/'settings.json').write_text('{"defaultProjectTrust":"always"}')
    (tmp/'agent'/'models.json').write_text(json.dumps({'providers':{'fixture':{'baseUrl':'http://127.0.0.1:1/v1','apiKey':'fixture','api':'openai-completions','models':[{'id':'fixture','name':'fixture'}]}}}))
    extra = tmp/'fixtures.ts'; extra.write_text('''import fs from 'node:fs';
export default function(pi) {
const dir=process.env.FIXTURE;
pi.on('before_agent_start', async (_event, ctx) => {
  fs.writeFileSync(dir+'/busy', '1');
  for(let i=0; i<150 && !fs.existsSync(dir+'/release'); i++) await new Promise(r=>setTimeout(r,30));
  ctx.abort();
});
pi.on('agent_settled',()=> { fs.writeFileSync(dir+'/settled','1'); });
pi.registerCommand('fixture-editor',{handler:async(_a,ctx)=>{ctx.ui.setEditorText('fixture unsent draft');}});
pi.registerCommand('fixture-start',{handler:async()=>{pi.sendUserMessage('fixture busy turn');}});
pi.registerShortcut('f8',{handler:async(ctx)=>{fs.writeFileSync(dir+'/draft',ctx.ui.getEditorText());}});
}
''')
    def js(src, *args):
        return subprocess.check_output(['node','-e',f"const store=require({str(scripts/'store.js')!r}), u=require({str(scripts/'updates.js')!r}); const file=process.argv[1], session=process.argv[2]; "+src,str(db),str(session),*map(str,args)],text=True, env=env).strip()
    js("const d=store.open(file); store.claimOwner(d,{pane_id:'fixture-pane',agent_session:session},()=>false); store.createSession(d,{title:'Fixture worker',intent:'test',cwd:process.cwd(),harness:'pi',summary:'Done: fixture'}); d.close();")
    master, slave = pty.openpty(); fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 48, 120, 0, 0));
    cli = ['pi','--provider','fixture','--model','fixture','--no-mcp','--no-extensions','--no-skills','--no-context-files','--no-prompt-templates','--no-tools','--session',str(session),'-e',str(scripts/'pi-updates.ts'),'-e',str(extra)]
    proc = subprocess.Popen(cli, cwd=tmp, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True); os.close(slave)
    output = b''
    def poll(predicate, seconds=8, optional=False):
        global output
        deadline = time.monotonic()+seconds
        while time.monotonic()<deadline:
            if select.select([master],[],[],0.05)[0]:
                try: output += os.read(master, 50000)
                except OSError: break
            if predicate(): return
        if not optional:
            raise AssertionError(output[-12000:].decode(errors='replace'))
    def send(s): os.write(master, s.encode())
    def entries(): return [e for e in map(json.loads, session.read_text().splitlines()) if e.get('customType')=='orchestrator-scheduled-update']
    try:
        poll(lambda: b'Fixture existing orchestrator chat' in output)
        send(f'/orchestrator-updates-bind {db}\r'); poll(lambda: b'Orchestrator chat bound' in output)
        js("u.configure(file,'resume')"); now=int(time.time()*1000)
        send('/fixture-editor\r'); poll(lambda: b'fixture unsent draft' in output)
        assert js("console.log(u.tick(file,+process.argv[3]))",now)=='queued'
        poll(lambda: len(entries())==1 and b'Scheduled orchestrator update' in output)
        send('\x1b[19~'); poll(lambda: (tmp/'draft').exists())
        assert (tmp/'draft').read_text() == 'fixture unsent draft'
        send('\x15'); send('/fixture-start\r'); poll(lambda: (tmp/'busy').exists())
        assert js("console.log(u.tick(file,+process.argv[3]))",now+600000)=='queued'
        assert js("console.log(u.tick(file,+process.argv[3]))",now+600000)=='pending'
        # The async fixture hook is still waiting: give the file event time to run.
        poll(lambda: False, seconds=.4, optional=True)
        assert len(entries())==1, 'no digest while the parent turn is busy'
        (tmp/'release').touch(); poll(lambda: len(entries())==2 and (tmp/'settled').exists())
        assert sum(e['type']=='message' and e['message']['role']=='user' for e in map(json.loads,session.read_text().splitlines()))==1, 'scheduled entries generated no user/model turns'
        print('PASS real Pi TUI: exact existing chat, durable/rendered custom entries, editor draft preserved, two ticks, one waits for busy parent; no scheduled model turns')
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=5)
        os.close(master)
