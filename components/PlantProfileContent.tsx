"use client";

import { Leaf, PawPrint, Bug } from "lucide-react";
import type { SVGProps } from "react";
import type { PlantProfile } from "@/lib/schema";
import { MarkdownView } from "./MarkdownView";
import { ProfileTags } from "./ProfileTags";

function MushroomIcon({ className, strokeWidth = 1.5, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...props}
    >
      <path d="M4 13a8 8 0 0 1 16 0Z" />
      <path d="M9.5 13v5a2.5 2.5 0 0 0 5 0v-5" />
      <path d="M9.5 8.5h.01" />
      <path d="M14.5 9.5h.01" />
    </svg>
  );
}

export function PlantProfileTags({ profile }: { profile: PlantProfile }) {
  return <ProfileTags tags={profile.tags} label="植物特点标签" />;
}

export function PlantAppearance({ profile }: { profile: PlantProfile }) {
  return (
    <p className="font-editorial mt-5 text-[15px] leading-[1.9] text-[#53604D] sm:text-base">
      {profile.appearance}
    </p>
  );
}

export function PlantProfileBody({ profile }: { profile: PlantProfile }) {
  return <ProfileBody profile={profile} category="plant" />;
}

const FUN_FACT_LABELS = {
  plant: "植物小趣闻",
  animal: "动物小趣闻",
  insect: "昆虫小趣闻",
  fungi: "真菌小趣闻",
} as const;

export function ProfileBody({
  profile,
  category,
}: {
  profile: Pick<PlantProfile, "sections" | "fun_fact">;
  category: "plant" | "animal" | "insect" | "fungi";
}) {
  const Icon =
    category === "plant"
      ? Leaf
      : category === "insect"
        ? Bug
        : category === "fungi"
          ? MushroomIcon
          : PawPrint;
  return (
    <div
      className="space-y-7"
      data-plant-profile={category === "plant" ? "true" : undefined}
      data-animal-profile={category === "animal" ? "true" : undefined}
      data-insect-profile={category === "insect" ? "true" : undefined}
      data-fungi-profile={category === "fungi" ? "true" : undefined}
    >
      {profile.sections.map((section, index) => (
        <section key={index} aria-label={section.title}>
          <h3 className="font-editorial mb-2.5 text-[17px] font-semibold tracking-tight text-[#1B241E]">
            {section.title}
          </h3>
          {section.paragraph && <MarkdownView content={section.paragraph} />}
          {section.points.length > 0 && (
            <ul className="mt-2.5 list-disc space-y-2 pl-5 text-[14px] leading-[1.8] text-[#2D3830] marker:text-[#7C8B71]">
              {section.points.map((point, pointIndex) => (
                <li key={pointIndex}>
                  <MarkdownView content={point} className="[&>p]:my-0 [&>p]:leading-[1.8]" />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      <aside
        aria-label={FUN_FACT_LABELS[category]}
        className="relative isolate overflow-hidden rounded-[1.4rem] border border-[#E1E6D7] bg-[#F1F3E9] px-5 py-6 sm:px-6"
      >
        <Icon aria-hidden="true" className="pointer-events-none absolute -right-3 -top-4 -z-10 h-32 w-32 rotate-[-22deg] text-[#7D916C]/10" strokeWidth={0.8} />
        <div className="mb-3 flex items-center gap-2 text-[#576B48]">
          <Icon aria-hidden="true" className="h-4 w-4" strokeWidth={1.5} />
          <h3 className="font-editorial text-lg font-medium">小趣闻</h3>
        </div>
        <MarkdownView content={profile.fun_fact} className="[&>p]:my-0 [&>p]:text-[#53604D] [&>p]:leading-[1.85]" />
      </aside>
    </div>
  );
}
