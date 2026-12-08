import {make,button,field,marker,serviceHeader} from '../dom.js';
import {availableWindows,chooseWindow,groupByPart,nextWindow} from '../../domain/appointments.js';

function renderList(parent,items,chosen) {
  parent.replaceChildren();
  for (const group of groupByPart(items)) {
    const section=make('section','',{class:'period'});
    section.append(make('h3',group.label));
    for (const item of group.items) {
      const row=make('div','',{class:'slot','data-slot':item.id,'data-available':item.available});
      const body=make('div');
      body.append(make('strong',item.label),make('p',item.period+' · 余量 '+item.remaining+' · '+item.reason));
      const control=button(chosen===item.id?'已选':'选择',undefined,{'data-choose':item.id,'aria-pressed':chosen===item.id});
      control.disabled=!item.available;
      row.append(body,control);
      section.append(row);
    }
    parent.append(section);
  }
  if (!items.length) parent.append(make('p','当天没有预约时段。'));
}

export function mountTimetable(container,{service,criteria,windows,travel}) {
  const root=make('section','',{class:'feature timetable-feature','data-feature':'slots'});
  root.append(serviceHeader(service));
  const people=make('input','',{type:'number',id:'people',min:1,max:12,value:1});
  const controls=make('div','',{class:'inline-form'});
  controls.append(field('人数',people),button('查看可办理时段','refresh-slots'));
  const list=make('div','',{id:'slots','aria-live':'polite'});
  const result=make('div','',{id:'slot-result',role:'status'});
  const info=make('p','',{class:'travel-note'});
  root.append(info,controls,result,list);
  let chosen=null;
  let items=[];
  let current=travel;
  function refresh() {
    marker('slots-update-begin');
    try {
      const blocked=current.status==='checking'||current.status==='unreachable';
      const basis=current.status==='ready'?current.seconds:0;
      items=availableWindows(windows,service,{...criteria,people:Number(people.value),travelSeconds:basis});
      if (blocked) {
        items=items.map(item=>({...item,available:false,waitSeconds:null,
          reason:current.status==='checking'?'路线确认中':'路线不可达'}));
      }
      if (!items.some(item=>item.id===chosen&&item.available)) chosen=null;
      root.dataset.travel=current.status;
      root.dataset.travelSeconds=current.status==='ready'?String(current.seconds):'';
      info.textContent=current.status==='ready'?'按已规划路程 '+Math.ceil(current.seconds/60)+' 分钟估算到达':
        current.status==='checking'?'路线重新确认中，时段暂不可选择':
        current.status==='unreachable'?'当前无可行路线，时段未按路线确认抵达':
        '尚未规划路线';
      if (current.status==='checking') result.textContent='路线重新确认中…';
      else if (current.status==='unreachable') result.textContent='路线暂时不可达，时段仅供参考';
      else result.textContent=nextWindow(items)?'最近可办理：'+nextWindow(items).period:'当前没有可办理时段';
      result.dataset.selected=chosen??'';
      renderList(list,items,chosen);
    } catch (error) {
      result.textContent=error.message;
      result.dataset.selected='';
      list.replaceChildren();
      items=[];
      chosen=null;
    }
    marker('slots-update-end');
  }
  controls.querySelector('button').addEventListener('click',refresh);
  list.addEventListener('click',event=>{
    const id=event.target.closest('[data-choose]')?.dataset.choose;
    if (!id) return;
    try {
      const item=chooseWindow(items,id);
      chosen=item.id;
      result.textContent='已选择 '+item.label+' '+item.period+'（仅供出行参考）';
      result.dataset.selected=id;
      renderList(list,items,chosen);
    } catch(error) {
      result.textContent=error.message;
      result.dataset.selected='';
    }
  });
  container.replaceChildren(root);
  refresh();
  return {
    beginUpdate() {
      current={status:'checking'};
      refresh();
    },
    updateTravel(next) {
      current=next;
      refresh();
    },
  };
}
