import React from 'react';


const tile = new URL('../../../resources/brand/lingxi-window.png', import.meta.url).href;

export function BrandIcon({ size }: { size: number }) {
  return <img draggable={false} aria-hidden="true" alt="" width={size} height={size} src={tile} />;
}
export function Pearl({ small = false }: { small?: boolean }) {
  if (small)
    return (
      <span className="lingxi-tile" aria-hidden="true">
        <BrandIcon size={23} />
      </span>
    );
  return <BrandIcon size={48}/>;
}
