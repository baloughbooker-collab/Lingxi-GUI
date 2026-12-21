import React, { useEffect, useRef } from 'react';

const clamp = (x:number) => Math.max(0,Math.min(1,x));
const ease = (x:number) => (1-Math.cos(Math.PI*clamp(x)))/2;

// Pose coordinates are relative to the waterline at y=85. The flukes have a
// separate joint so they can drive the upstroke before the head clears the sea.
export function Dolphin() {
  const root=useRef<SVGSVGElement>(null);
  useEffect(()=>{
    const svg=root.current!;
    const part=(name:string)=>svg.querySelector<SVGElement>('.'+name)!;
    const body=part('swimmer'),tail=part('tail'),fin=part('fin');
    const sprays=[...svg.querySelectorAll<SVGGElement>('.splash')].map(g=>({
      foam:g.querySelector('path')!,ring:g.querySelector('ellipse')!, drops:[...g.querySelectorAll('circle')]
    }));
    const reduced=matchMedia('(prefers-reduced-motion: reduce)');
    let raf=0, last=-Infinity, start=-10000, next=performance.now()+3200;
    function frame(now:number){
      const still=reduced.matches;
      if(!still)raf=requestAnimationFrame(frame);
      if(!still && now-last<30)return;
      last=now;
      if(!still && now>=next){start=now;next=now+12500}
      const t=still?10:(now-start)/1000;
      const beat=still?0:now*.0048;
      const glide=still ? .52:clamp((now-next+12500-2650)/9850);
      const idleX=74+48*glide, idleY=66+3*Math.sin(beat*.74);
      let x=idleX,y=idleY,angle=-4+3*Math.cos(beat*.74),scale=.505;
      if(t<.54){
        // Gather speed under the surface.
        const p=ease(t/.54);
        // Swim forward into the dive, reposition only once submerged.
        const takeoff=122+18*Math.sin(Math.PI*p);
        x=takeoff+(51-takeoff)*ease((p-.42)/.47); y+=(84-y)*p+52*Math.sin(Math.PI*p);
        angle+=(-42-angle)*p+61*Math.sin(Math.PI*p);
      } else if(t<1.63){
        const p=(t-.54)/1.09;
        x=51+96*p; y=84-218*p*(1-p);
        angle=-42+104*p; scale-=.045*Math.sin(Math.PI*p);
      } else if(t<2.65){
        const p=ease((t-1.63)/1.02);
        x=147+(idleX-147)*p-33*Math.sin(Math.PI*p);
        y=84+(idleY-84)*p+44*Math.sin(Math.PI*p);
        angle=62+(angle-62)*p-35*Math.sin(Math.PI*p);
      }
      body.setAttribute('transform',`translate(${x} ${y}) rotate(${angle}) scale(${scale}) translate(-104 -63)`);
      const kick=still?0:Math.sin(beat*1.45)*22 + (t<2.65?9*Math.sin(t*10):0);
      tail.setAttribute('transform',`rotate(${kick} 58 73)`);
      fin.setAttribute('transform',`rotate(${13*Math.cos(beat)} 133 87)`);
      if(t>3.5 && !still && svg.dataset.dry==='true')return;
      svg.dataset.dry=String(t>3.5);
      sprays.forEach(({ring,drops,foam},n)=>{
        const dt=t-[.49,1.34,2.13][n], reach=[44,161,75][n];
        const p=clamp(dt/1.15);
        ring.setAttribute('rx',String(4+36*p));ring.setAttribute('ry',String(1+6*p));
        ring.setAttribute('opacity',String(1-p));
        ring.setAttribute('cx',String(reach));
        if(dt<0)ring.setAttribute('opacity','0');
        const fan=Math.max(0,Math.sin(Math.PI*clamp(dt/.56)));
        foam.setAttribute('transform',`translate(${reach} 86) scale(${.45+p*1.7} ${n===2?fan*.55:fan})`);
        foam.setAttribute('opacity',String(fan));
        drops.forEach((dot,i)=>{
          const age=dt-(i%4)*.032;
          const speed=(n===2?70:139)+((i*i*19+17*i)%87);
          const h=speed*age-238*age*age;
          const visible=age>0 && h>0;
          dot.setAttribute('opacity',visible?'1':'0');
          if(!visible)return;
          const dx=(i%2?1:-1)*(15+((i*41+i*i*3)%73))*age;
          dot.setAttribute('cx',String(reach+dx));dot.setAttribute('cy',String(85-h));
        });
      });
    }
    const restart=()=>{cancelAnimationFrame(raf);last=-Infinity;frame(performance.now())};
    restart();reduced.addEventListener('change',restart);
    return ()=>{cancelAnimationFrame(raf);reduced.removeEventListener('change',restart)};
  },[]);
  return <svg ref={root} className="island-dolphin" viewBox="0 0 200 102" aria-hidden="true">
    <defs>
      <linearGradient id="lx-sea" x2=".32" y2="1"><stop stopColor="#0d4463"/><stop offset=".64" stopColor="#077788"/><stop offset="1" stopColor="#36dbcb"/></linearGradient>
      <linearGradient id="lx-wave"><stop stopColor="#36caaa" stopOpacity="0"/><stop offset=".5" stopColor="#16989f"/><stop offset="1" stopColor="#36caaa" stopOpacity="0"/></linearGradient>
      <clipPath id="lx-horizon"><path d="M0 0H200V84Q144 89 101 85T0 85Z"/></clipPath>
    </defs>
    <ellipse cx="100" cy="85" rx="82" ry="4" fill="url(#lx-wave)" opacity=".45"/>
    <g clipPath="url(#lx-horizon)">
      <g className="swimmer" fill="url(#lx-sea)" stroke="#d8fffb" strokeWidth="3.2" strokeLinejoin="round">
        <path className="tail" d="M69 49Q49 55 32 93Q30 71 5 67Q8 88 23 99Q6 104 3 126Q26 124 35 107Q51 86 74 87Z"/>
        <path d="M40 81Q54 46 86 32Q86 19 75 12Q102 9 117 29Q168 34 175 65L192 68Q202 72 189 77L168 85Q140 99 97 90Q58 81 42 96" />
        <path d="M40 86Q57 48 74 48L79 83Q59 83 40 96Z" stroke="none" fill="#087384"/>
        <g stroke="none">
          <circle cx="122" cy="62" r="13" fill="#ffbf86"/>
          <path fill="#fff5ce" d="M69 77Q95 64 115 77Z"/>
          <path fill="#eefff6" d="M93 74Q94 61 85 51Q96 58 98 74ZM86 53Q80 46 67 57Q70 44 85 49Q79 41 71 41Q82 36 88 47Q92 36 102 39Q95 41 91 48Q103 42 108 54Q99 49 91 52Q101 56 98 64Q94 56 87 54Q78 57 77 65Q74 57 86 53"/>
          <path d="M43 92Q63 69 114 76T178 75Q152 95 105 89Q64 80 43 92" fill="#43d2c9"/>
          <path d="M51 85Q75 71 116 79T171 78" fill="none" stroke="#edfffa" strokeWidth="2.5"/>
          <circle cx="156" cy="62" r="3.6" fill="white"/>
          <path d="M134 42l2 5 5 2-5 1-2 5-1-5-5-1 5-2z" fill="#fff9ce"/>
        </g>
        <path className="fin" d="M120 87Q113 102 96 113Q125 114 142 86" fill="#3bcabe"/>
      </g>
    </g>
    <g className="wake" fill="none" strokeLinecap="round">
      <path d="M12 85Q100 83 188 85" stroke="url(#lx-wave)" strokeWidth="2.5"/>
      <path d="M57 85q40 2 84 0" stroke="#e2fffc" strokeWidth="1.3"/>
    </g>
    {[0,1,2].map(n=><g className="splash" key={n}>
      <path fill="#64dfe5" stroke="#d8ffff" strokeWidth="1.4" strokeLinejoin="round" d="M-22 0Q-10-3-25-22Q-11-17-7-9Q-7-19-14-28Q-2-24 1-9Q5-19 19-24Q10-14 9-8Q17-14 27-14Q13-7 20 0Z"/>
      <ellipse cy="86" fill="none" stroke="#95fff6" strokeWidth="1.5"/>
      {Array.from({length:14},(_,i)=><circle key={i} r={1+i%3*.65} fill={i%3?'#79e7ed':'#ecffff'} stroke="#238798" strokeWidth=".45"/>)}
    </g>)}
  </svg>
}
