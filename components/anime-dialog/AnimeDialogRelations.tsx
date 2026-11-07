"use client";

import Image from "next/image";
import Link from "next/link";
import { type MouseEvent, memo } from "react";
import type { AnimeRelation } from "@/types/animeData";
import { getRelationTypeBadgeStyle } from "./utils";

interface AnimeDialogRelationsProps {
	entries: AnimeRelation[];
	onAnimeRelationClick: (event: MouseEvent<HTMLElement>, animeId: number, url: string) => void;
}

export const AnimeDialogRelations = memo(function AnimeDialogRelations({
	entries,
	onAnimeRelationClick,
}: AnimeDialogRelationsProps) {
	if (entries.length === 0) {
		return null;
	}

	return (
		<div className="flex min-w-0 w-full flex-col gap-2">
			<h1 className="text-2xl font-bold">Relations</h1>
			<div className="grid min-w-0 w-full grid-cols-1 gap-3 xl:grid-cols-2">
				{entries.map((entry) => {
					const relationType = entry.type;
					// Older saved details can lack the relation name, so it falls back like .pb_hooks/lib/details.js does
					const relationLabel = entry.relation || "Other";
					const relationName = relationLabel.toLowerCase();
					const shouldOpenInternalAnime =
						relationType === "anime" && (relationName === "prequel" || relationName === "sequel");
					const relationCardClass =
						"relative flex min-w-0 gap-3 rounded-lg border border-card-inner-border bg-card-inner p-3 hover:scale-103 transition-transform duration-300 ease-in-out";
					const relationCardContent = (
						<>
							<span
								className={`absolute top-2 right-2 rounded-sm border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${getRelationTypeBadgeStyle(relationType)}`}
							>
								{relationType}
							</span>
							<div className="relative h-20 w-14 shrink-0 overflow-hidden rounded-md bg-background">
								{entry.image_url && (
									<Image className="object-cover" src={entry.image_url} alt={entry.name} sizes="3.5rem" fill />
								)}
							</div>
							<div className="min-w-0 pr-12">
								<h3 className="truncate text-sm font-semibold">{relationLabel}</h3>
								<p className="mt-2 truncate text-sm text-muted">{entry.name}</p>
							</div>
						</>
					);

					if (shouldOpenInternalAnime) {
						return (
							<button
								key={`${entry.relation}-${entry.type}-${entry.mal_id}`}
								type="button"
								data-umami-event={`[ANIME] Show Relation (${entry.mal_id})`}
								data-umami-event-url={entry.url}
								className={`${relationCardClass} cursor-pointer text-left`}
								title={entry.name}
								onClick={(event) => onAnimeRelationClick(event, entry.mal_id, entry.url)}
							>
								{relationCardContent}
							</button>
						);
					}

					return (
						<Link
							key={`${entry.relation}-${entry.type}-${entry.mal_id}`}
							href={entry.url}
							target="_blank"
							data-umami-event={`[ANIME] Show Relation (${entry.mal_id})`}
							data-umami-event-url={entry.url}
							className={relationCardClass}
							title={entry.name}
						>
							{relationCardContent}
						</Link>
					);
				})}
			</div>
		</div>
	);
});
