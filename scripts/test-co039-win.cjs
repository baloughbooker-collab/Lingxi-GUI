// Win32 hidden, synthetic document only. Never inspect the user's active window.
const fs=require('fs'),path=require('path'),k=require('koffi'),assert=require('assert/strict')
function fromBundle(){
const file=path.resolve(process.argv[2]),src=fs.readFileSync(file,'utf8')
const ext=src.slice(0,src.lastIndexOf('// electron/main/index.ts\nvar WIN_WIDTH'))
const api=Function('require','__filename','__dirname','module',ext+'\nreturn {createWin32WindowIdentityProvider,isSameWindowIdentity,WINDOW_OCR_PROBE_SCRIPT}')(id=>id==='electron'?{}:require(id),__filename,__dirname,{exports:{}})
return api
}
function run(api){
const u=k.load('user32.dll'),create=u.func('uintptr_t CreateWindowExW(uint32_t,str16,str16,uint32_t,int,int,int,int,uintptr_t,uintptr_t,uintptr_t,uintptr_t)'),rename=u.func('int SetWindowTextW(uintptr_t,str16)'),destroy=u.func('int DestroyWindow(uintptr_t)')
const hwnd=Number(create(0,'STATIC','A.docx',0,0,0,100,100,0,0,0,0));assert(hwnd)
try{
 const get=api.createWin32WindowIdentityProvider({getForegroundHwnd:()=>hwnd})
 const a=get();assert(a);rename(hwnd,'*A.docx');const dirty=get()
 rename(hwnd,'B.docx');const b=get();assert(b)
 const same=api.isSameWindowIdentity(a,dirty),changed=!api.isSameWindowIdentity(a,b)
 console.log({same,changed});assert(same&&changed)
}finally{destroy(hwnd)}

}
module.exports=run
if(require.main===module)run(fromBundle())
