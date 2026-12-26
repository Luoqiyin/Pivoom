import type { ProcessView, ProcessOrigin, ProcessActivity } from './process.mts'

// Synthetic owner-only snapshots. The reply is rendered by chat, outside the fold.
function sample(state: ProcessView['state'], id: string): ProcessView {
  const source: ProcessOrigin = { space_id:'lobby', member_id:'member-'+id,
    attempt_id:'attempt-'+id, source_message_id:'demo-question' }
  const first = '2026-12-23T04:00:00.000Z'
  const start = '2026-12-23T04:00:01.000Z'
  const end = '2026-12-23T04:00:04.000Z'
  if (state === 'unknown') return {...source,state,last_activity_at:first,entries:[],reply:null}
  const step: ProcessActivity = {...source,type:'activity',seq:2,event_id:id+'-2',
    step_id:'step-1',kind:'read',summary:'读取 说明.md',status:state,
    created_at:start,started_at:start,ended_at:state==='running'||state==='waiting'?null:end}
  return {...source,state,last_activity_at:step.ended_at??start,
    entries:[{...source,type:'speech',seq:1,event_id:id+'-1',message_id:'speech-'+id,
      phase:'complete',created_at:first,text:'我先核对说明里的要求。'},step],
    reply:state==='completed'?{...source,type:'reply',message_id:'answer-'+id,
      created_at:end,text:'已核对，共三项要求。'}:null}
}
export const processExamples = {
  running:sample('running','a'), waiting:sample('waiting','b'),
  failed:sample('failed','c'), completed:sample('completed','d'),
  parallel:[sample('running','e'),sample('waiting','f')],
  lastActivityOnly:sample('unknown','g')
}
