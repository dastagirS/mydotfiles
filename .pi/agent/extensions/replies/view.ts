import { Container, Markdown, Text, matchesKey, truncateToWidth, stripTerminalSequences, type Component, type TUI, type OverlayHandle } from '@earendil-works/pi-tui';
import { getMarkdownTheme, type Theme } from '@earendil-works/pi-coding-agent';
import { LIMITS, type Reply, type Snapshot } from './model.ts';

const MENU_ITEMS_MAX = 20;
const MENU_PADDING_X = 2;
const PREVIEW_CHARS_MAX = 640;
const REPLY_LABEL_CHARS = 8;

type NativeMessage = { content?: unknown; [key: string]: unknown };
type NativeContentPart = { type?: unknown; text?: unknown };
interface NativeMessageComponent extends Component {
 lastMessage?: NativeMessage | null;
 contentContainer?: Container;
 children?: Component[];
 messageId?: string;
 isStreaming?: boolean;
}
interface NativeTranscriptView extends Component {
 primary?: boolean;
 scrollTo(row: number, options?: { disableFollow?: boolean }): void;
 getContentWidth(columns: number): number;
 child?: Component;
 children: Component[];
 scrollTop?: number;
 isFollowingEnd?: boolean;
}
interface NativeLayoutEntry { component?: Component }
interface NativeLayoutRoot { layoutType?: string; entries?: NativeLayoutEntry[] }
type TuiWithLayout = TUI & { layoutRoot?: NativeLayoutRoot };
interface NativeLayoutItem { component: Component; row: number; depth: number }


function safe(text:string):string { return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g,''); }
function summary(text:string):string { return safe(text.slice(0,PREVIEW_CHARS_MAX)).replace(/\s+/g,' ').replace(/^[#*>\s]+/,'').trim(); }
function fingerprint(text:string):number { let hash=2166136261;for(let index=0;index<text.length;index+=1){hash^=text.charCodeAt(index);hash=Math.imul(hash,16777619);}return hash>>>0; }

function nativeBodyRow(component:NativeMessageComponent,row:number,width:number):number|undefined {
 const parts=component.lastMessage?.content;
 if(!Array.isArray(parts)||parts.length>LIMITS.contentPartsMax)return undefined;
 if(!parts.some(value=>{const part=value as NativeContentPart;return part?.type==='thinking';}))return row;
 const bodyPart=parts.find(value=>{const part=value as NativeContentPart;return part?.type==='text'&&typeof part.text==='string'&&part.text.trim();}) as NativeContentPart|undefined;
 const body=typeof bodyPart?.text==='string'?bodyPart.text.trim():undefined;
 const children=component.contentContainer?.children;
 if(!body||!Array.isArray(children)||children.length>LIMITS.contentPartsMax||component.children?.length!==1||component.children[0]!==component.contentContainer)return undefined;
 let offset=0;let found:number|undefined;
 for(const child of children){
  if(typeof child?.render!=='function')return undefined;
  const childText=(child as Component & {text?: unknown}).text;
  if(childText===body){if(found!==undefined)return undefined;found=row+offset;}
  offset+=child.render(width).length;if(offset>LIMITS.renderRowsMax)return undefined;
 }
 return found;
}

export class ReplyNavigator {
 private tui!:TuiWithLayout;
 private theme:Theme;
 private originalRoot:NativeLayoutRoot|undefined;
 private view!:NativeTranscriptView;
 private originalDocument!:Component;
 private combined:Container|undefined;
 private snapshot:Snapshot={replies:[],limited:false};
 private selectedId:string|undefined;
 private promotedId:string|undefined;
 private savedRows=new Map<string,number>();
 private archiveLines:string[]|undefined;
 private archiveWidth=0;
 private savedCache=new Map<string,{text:string;question:string;component:Container}>();
 private archive:Component;
 private menu:OverlayHandle|undefined;
 private disposed=false;
 private warnings=new Set<string>();
 private menuId:string|undefined;
 private nativeRows=new Map<string,number>();
 private nativeWidth=0;
 private snapshotSignature='';
 private searchText=new Map<string,string>();
 private searchTextSignature='';
 private filter='';
 private filterMode=false;

 constructor(theme:Theme, private warn:(message:string)=>void, private beforeJump:()=>boolean=()=>true) {
  this.theme=theme;
  this.archive={render:width=>this.renderArchive(width),invalidate:()=>{this.savedCache.clear();this.savedRows.clear();this.archiveLines=undefined;}};
 }
 attach(tui:TUI):boolean {
  if(this.disposed)return false;
  this.tui=tui as TuiWithLayout;
  if(tui.mode!=='fullscreen')return false;
  if(this.isMounted())return true;
  const root=this.tui.layoutRoot;
  const layout=root?.layoutType==='vstack'&&Array.isArray(root.entries)?{type:root.layoutType,entries:root.entries}:undefined;
  if(layout?.type!=='vstack'||layout.entries.length!==2)return false;
  const view=layout.entries[0]?.component as NativeTranscriptView|undefined;
  if(view?.primary!==true||typeof view.scrollTo!=='function'||typeof view.getContentWidth!=='function'||!view.child||!Array.isArray(view.children)||view.children.length!==1||view.children[0]!==view.child)return false;
  this.originalRoot=root as NativeLayoutRoot;this.view=view;this.originalDocument=view.child;
  this.combined=new Container();this.combined.addChild(this.archive);this.combined.addChild(this.originalDocument);
  try {
   // Keep the native root, primary viewport and dock; only the UI history document is extended.
   view.child=this.combined;view.children[0]=this.combined;
   this.tui.requestRender();return true;
  } catch {
   view.child=this.originalDocument;view.children[0]=this.originalDocument;
   this.combined=undefined;return false;
  }
 }
 isMounted():boolean { return !this.disposed&&this.combined!==undefined&&this.tui?.mode==='fullscreen'&&this.tui.layoutRoot===this.originalRoot&&this.view?.child===this.combined; }
 syncLayout():void {
  if(this.disposed||!this.tui||this.isMounted())return;
  this.nativeRows.clear();this.nativeWidth=0;
  if(this.combined&&this.view.child===this.combined){this.view.child=this.originalDocument;this.view.children[0]=this.originalDocument;}
  if(this.tui.mode==='fullscreen'&&(!this.originalRoot||this.tui.layoutRoot===this.originalRoot))this.attach(this.tui);
 }
 update(snapshot:Snapshot,theme:Theme):void {
  if(this.disposed)return;
  if(this.theme!==theme){this.theme=theme;this.savedCache.clear();this.archiveLines=undefined;}
  const oldReplies=this.snapshot.replies;
  const signature=snapshot.replies.map(reply=>`${reply.id}:${reply.role}:${reply.archived?1:0}:${reply.text.length}:${fingerprint(reply.text)}:${reply.question.length}`).join('|');
  const layoutChanged=signature!==this.snapshotSignature;
  if(layoutChanged){this.nativeRows.clear();this.nativeWidth=0;this.snapshotSignature=signature;}
  const oldSaved=oldReplies.filter(reply=>reply.archived||reply.id===this.promotedId).map(reply=>reply.id).join('|');
  const newSaved=snapshot.replies.filter(reply=>reply.archived||reply.id===this.promotedId).map(reply=>reply.id).join('|');
  const selectionMoved=snapshot.replies.some(reply=>reply.id===this.selectedId&&reply.archived&&oldReplies.some(previous=>previous.id===reply.id&&!previous.archived));
  const previousHeight=this.savedHeight();const previousTop=this.view?.scrollTop??0;
  const following=this.view?.isFollowingEnd??true;
  this.snapshot=snapshot;
  if(layoutChanged||oldSaved!==newSaved)this.archiveLines=undefined;
  if(!snapshot.replies.some(reply=>reply.id===this.selectedId))this.selectedId=snapshot.replies.at(-1)?.id;
  if(!snapshot.replies.some(reply=>reply.id===this.menuId))this.menuId=this.selectedId;
  if(this.filter&&!this.menuRows().some(reply=>reply.id===this.menuId))this.menuId=this.menuRows().at(-1)?.id;
  if(!snapshot.replies.some(reply=>reply.id===this.promotedId))this.promotedId=undefined;
  const ids=new Set(snapshot.replies.map(reply=>reply.id));
  for(const id of this.savedCache.keys())if(!ids.has(id))this.savedCache.delete(id);
  if(this.isMounted()){
   if(oldSaved!==newSaved&&!following){
    const height=this.savedHeight();this.tui.renderNow();
    // Compaction changes row ownership; an old numeric offset must not land on another reply.
    const selectedRow=selectionMoved?this.savedRows.get(this.selectedId??''):undefined;
    if(selectedRow!==undefined)this.view.scrollTo(selectedRow,{disableFollow:true});
    else if(previousTop>=previousHeight)this.view.scrollTo(previousTop+height-previousHeight,{disableFollow:true});
   }
   this.tui.requestRender();
  }
 }
 private menuRows():Reply[] { const query=this.filter.trim().toLowerCase(); if(!query)return this.snapshot.replies; if(this.searchTextSignature!==this.snapshotSignature){this.searchText=new Map(this.snapshot.replies.map(reply=>[reply.id,`${reply.role}\n${reply.text}\n${reply.question}`.toLowerCase()]));this.searchTextSignature=this.snapshotSignature;} return this.snapshot.replies.filter(reply=>(this.searchText.get(reply.id)??'').includes(query)); }
 private width():number { return this.view.getContentWidth(this.tui.terminal.columns); }
 private savedHeight():number { return this.tui&&this.view?this.renderArchive(this.width()).length:0; }
 private renderArchive(width:number):string[] {
  if(this.disposed||width<1){this.savedRows.clear();return [];}
  if(this.archiveLines&&this.archiveWidth===width)return this.archiveLines;
  this.savedRows.clear();const lines:string[]=[];
  try {
   for(const reply of this.snapshot.replies){
    if(!reply.archived&&reply.id!==this.promotedId)continue;
    let saved=this.savedCache.get(reply.id);
    if(!saved||saved.text!==reply.text||saved.question!==reply.question){
     const component=new Container();
     component.addChild(new Text(this.theme.fg('accent',`Saved ${reply.role==='user'?'user':'agent'} · ${reply.id.slice(0,REPLY_LABEL_CHARS)}`),1,1));
     if(reply.question)component.addChild(new Text(this.theme.fg('muted',summary(reply.question)),1,0));
     component.addChild(new Markdown(safe(reply.text),1,1,getMarkdownTheme()));
     saved={text:reply.text,question:reply.question,component};this.savedCache.set(reply.id,saved);
    }
    const rendered=saved.component.render(width);
    if(lines.length+rendered.length>LIMITS.renderRowsMax){lines.push(this.theme.fg('warning',truncateToWidth('Saved item display limit reached; newer context remains below.',width)));break;}
    this.savedRows.set(reply.id,lines.length);lines.push(...rendered);
   }
  } catch {this.savedRows.clear();this.fail('Saved prompt/reply rendering unavailable.');this.archiveWidth=width;this.archiveLines=[truncateToWidth('Saved prompt/reply history unavailable.',width)];return this.archiveLines;}
  this.archiveWidth=width;this.archiveLines=lines;return lines;
 }
 private frame(body:string[],width:number):string[] {
  if(width<4)return body.map(line=>truncateToWidth(line,width));
  const inside=Math.max(1,width-2);const contentWidth=Math.max(1,inside-MENU_PADDING_X*2);const pad=' '.repeat(MENU_PADDING_X);const border=(text:string)=>this.theme.fg('borderMuted',text);
  return [border('┌'+'─'.repeat(inside)+'┐'),...body.map(line=>border('│')+pad+truncateToWidth(line,contentWidth,'…',true)+pad+border('│')),border('└'+'─'.repeat(inside)+'┘')];
 }
 openMenu():void {
  if(!this.isMounted()){this.notifyUnavailable();return;}
  if(this.menu||this.tui.hasOverlay())return;
  this.filter='';this.filterMode=false;this.menuId=this.selectedId??this.snapshot.replies.at(-1)?.id;
  const close=()=>{this.menu?.hide();this.menu=undefined;};
  const move=(change:number)=>{
   const rows=this.menuRows();const current=Math.max(0,rows.findIndex(reply=>reply.id===this.menuId));
   this.menuId=rows[Math.max(0,Math.min(rows.length-1,current+change))]?.id;this.tui.requestRender();
  };
  let renderedIds:string[]=[];
  const component:Component={invalidate(){},render:width=>{
   const rows=this.menuRows();const count=Math.max(1,Math.min(MENU_ITEMS_MAX,this.tui.terminal.rows-9));
   const current=Math.max(0,rows.findIndex(reply=>reply.id===this.menuId));const start=Math.max(0,Math.min(current-Math.floor(count/2),rows.length-count));
   const selected=rows.slice(start,start+count);renderedIds=selected.map(reply=>reply.id);
   const body=[this.theme.fg('accent',' Replies'),''];
   for(const reply of selected){body.push(this.theme.fg(reply.id===this.menuId?'accent':'text',`${reply.id===this.menuId?'›':' '} ${reply.role==='user'?'user':'agent'} · ${summary(reply.text)}`));}
   if(!selected.length)body.push(this.filter?' No user or agent message matches.':' No user or agent messages yet.');
   if(this.filterMode||this.filter)body.push(this.theme.fg('muted',` Filter: ${this.filter}${this.filterMode?'▌':''}`));
   body.push('',this.theme.fg('muted',this.filterMode?' Type to filter · Enter jump · Esc clear':' / filter · ↑↓ browse · Enter jump · Esc close'));return this.frame(body,width);
  },handleInput:input=>{
   if(this.filterMode){
    if(matchesKey(input,'escape')){this.filter='';this.filterMode=false;this.menuId=this.snapshot.replies.at(-1)?.id;this.tui.requestRender();return;}
    if(matchesKey(input,'backspace')){this.filter=this.filter.slice(0,-1);this.menuId=this.menuRows().at(-1)?.id;this.tui.requestRender();return;}
    if(matchesKey(input,'return')&&this.menuId){const id=this.menuId;close();this.jump(id);return;}
    if(typeof input==='string'&&input.length===1&&input>=' '&&input!=='\x7f'){this.filter+=input;this.menuId=this.menuRows().at(-1)?.id;this.tui.requestRender();return;}
    return;
   }
   if(input==='/'||input==='f'){this.filterMode=true;this.tui.requestRender();return;}
   if(matchesKey(input,'escape')||input==='q'){close();return;}
   if(matchesKey(input,'up'))move(-1);else if(matchesKey(input,'down'))move(1);
   else if(matchesKey(input,'pageUp'))move(-MENU_ITEMS_MAX);else if(matchesKey(input,'pageDown'))move(MENU_ITEMS_MAX);
   else if(matchesKey(input,'home')){this.menuId=this.menuRows()[0]?.id;this.tui.requestRender();}
   else if(matchesKey(input,'end')){this.menuId=this.menuRows().at(-1)?.id;this.tui.requestRender();}
   else if(matchesKey(input,'return')&&this.menuId){const id=this.menuId;close();this.jump(id);}
  },handleMouse:event=>{
   if(event.type==='wheel'){move(event.wheelDelta??0);return {handled:true};}
   if(event.type==='press')return {handled:true};
   if(event.type==='click'&&event.button==='left'){
    const bounds=this.menu?.getBounds();const localY=bounds&&event.y>=bounds.row?event.y-bounds.row:event.y;const index=localY-3;const id=index>=0?renderedIds[index]:undefined;
    if(id){close();this.jump(id);}return {handled:true};
   }
  }};
  this.menu=this.tui.showOverlay(component,{anchor:'center',width:Math.min(84,Math.max(30,Math.floor(this.tui.terminal.columns*0.7))),maxHeight:'90%',margin:0});
 }
 private locateNative(reply:Reply):number|undefined {
  const width=this.width();if(width!==this.nativeWidth){this.nativeWidth=width;this.nativeRows.clear();}
  const cached=this.nativeRows.get(reply.id);if(cached!==undefined)return cached;
  const pending:NativeLayoutItem[]=[{component:this.originalDocument,row:this.savedHeight(),depth:0}];
  let nodes=0;let renderedRows=0;const seen=new Set();
  if(this.snapshot.replies.filter(item=>!item.archived&&item.message===reply.message).length!==1)return undefined;
  let found:{component:NativeMessageComponent;row:number}|undefined;
  while(pending.length){
   const item=pending.pop()!;const component=item.component as NativeMessageComponent;
   if(++nodes>LIMITS.layoutNodesMax||item.depth>LIMITS.layoutDepthMax||seen.has(component))return undefined;
   seen.add(component);
   const matches=reply.role==='user'?component?.constructor?.name==='UserMessageComponent'&&component.messageId===reply.id:component?.lastMessage===reply.message&&component.isStreaming!==true;
   if(matches){if(found)return undefined;found={component,row:item.row};}
   if(component?.constructor?.name!=='Container'||!Array.isArray(component.children))continue;
   if(component.children.length+pending.length>LIMITS.layoutNodesMax)return undefined;
   const rows=component.render(width);renderedRows+=rows.length;
   if(renderedRows>LIMITS.renderRowsMax)return undefined;
   const children:NativeLayoutItem[]=[];let offset=0;
   for(const child of component.children){
    if(typeof child?.render!=='function')return undefined;
    const height=child.render(width).length;renderedRows+=height;if(renderedRows>LIMITS.renderRowsMax)return undefined;
    children.push({component:child,row:item.row+offset,depth:item.depth+1});offset+=height;
   }
   if(offset!==rows.length)return undefined;
   for(let index=children.length-1;index>=0;index-=1)pending.push(children[index]);
  }
  const row=found?(reply.role==='user'?found.row:nativeBodyRow(found.component,found.row,width)):undefined;
  if(row!==undefined)this.nativeRows.set(reply.id,row);
  return row;
 }
 jump(id:string):boolean {
  if(this.disposed)return false;
  try {if(!this.beforeJump())return false;}catch{this.fail('Reply history could not be validated before navigation.');return false;}
  if(!this.isMounted()){this.notifyUnavailable();return false;}
  const reply=this.snapshot.replies.find(item=>item.id===id);if(!reply){this.fail('That prompt or reply is no longer on this branch.');return false;}
  try {
   this.tui.renderNow();let row=this.savedRows.get(id);
   if(row===undefined)row=this.locateNative(reply);
   if(row===undefined){
    // A renderer wrapper or edited message must never make a text guess jump to the wrong reply.
    this.promotedId=id;this.archiveLines=undefined;this.savedHeight();this.tui.renderNow();row=this.savedRows.get(id);
   }
   if(row===undefined){this.fail('This item exceeds the safe display limit.');return false;}
   this.selectedId=id;
   this.view.scrollTo(row,{disableFollow:true});this.tui.requestRender();return true;
  } catch {this.fail('Reply navigation unavailable; conversation state was not changed.');return false;}
 }
 private fail(message:string):void {if(!this.warnings.has(message)){this.warnings.add(message);try{this.warn(message);}catch{console.error('[replies] UI notice unavailable.');}}}
 private notifyUnavailable():void {this.fail('Reply navigation requires a supported Pi fullscreen layout. No settings were changed.');}
 dispose():void {
  if(this.disposed)return;this.disposed=true;
  try{this.menu?.hide();}catch{this.fail('Reply overlay cleanup failed.');}finally{this.menu=undefined;}
  try{
   if(this.combined&&this.view.child===this.combined){this.view.child=this.originalDocument;this.view.children[0]=this.originalDocument;}
   this.tui?.requestRender();
  }catch{this.fail('Reply layout cleanup failed; reload the parent session before further navigation.');}
  this.savedCache.clear();this.savedRows.clear();this.nativeRows.clear();this.searchText.clear();this.searchTextSignature='';this.archiveLines=undefined;this.snapshot={replies:[],limited:false};
 }
}
