import Image from "next/image";
import { Bird, Bug, Sprout } from "lucide-react";
import { SafeImage } from "./SafeImage";

export function SpecimenLens({ preview }: { preview?: string }) {
  return (
    <div className="specimen-lens" aria-hidden="true">
      <svg viewBox="-230 -160 460 320" fill="none" stroke="currentColor">
        <circle r="146" opacity=".26" strokeDasharray="2 5" />
        <circle r="131" opacity=".24" />
        <circle r="106" opacity=".16" />
        <g strokeWidth="5" opacity=".41">
          <circle r="139" strokeDasharray="1 7" />
        </g>
        <g strokeWidth="2" strokeLinecap="round" opacity=".7">
          <path d="M-132 -75v-16q0-9 9-9h16 M107 -100h16q9 0 9 9v16 M132 75v16q0 9-9 9h-16 M-107 100h-16q-9 0-9-9v-16" />
        </g>
        <path opacity=".55" d="M-217 20h47l34-34h34 M108 19h37l38-38h32 M-180 -82h12m-6-6v12 M162 82h12m-6-6v12" />
        <g fill="currentColor" strokeWidth="0">
          <circle cx="-217" cy="20" r="2.5" />
          <circle cx="215" cy="-19" r="2.5" />
          <circle cx="-143" cy="32" r="3" />
          <circle cx="89" cy="-116" r="3" />
        </g>
      </svg>
      {preview ? (
        <SafeImage src={preview} alt="" className="sample-preview" />
      ) : (
        <Image src="/swallowtail.webp" alt="" width={800} height={800} unoptimized />
      )}
    </div>
  );
}

export function SpeciesList() {
  return (
    <ul className="species-list" aria-label="支持识别的类群">
      <li><Sprout />植物</li>
      <li>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
          <path d="M4 13c-4 0-1-10 8-10s12 10 8 10H4ZM10 13l-1 6q0 2 3 2t3-2l-1-6M7 9l1-1m6-1 1 1" />
        </svg>
        真菌
      </li>
      <li><Bug />昆虫</li>
      <li><Bird />动物</li>
    </ul>
  );
}
