export function getYoutubeEmbedUrl(videoId: string | null | undefined, autoplay = false): string | undefined {
	if (!videoId) {
		return undefined;
	}

	return `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=${autoplay ? "1" : "0"}`;
}

export function getRelationTypeBadgeStyle(type: string): string {
	switch (type.toLowerCase()) {
		case "anime":
			return "bg-sky-500/20 text-sky-200 border-sky-400/30";
		case "manga":
			return "bg-emerald-500/20 text-emerald-200 border-emerald-400/30";
		default:
			return "bg-card text-muted border-card-inner-border";
	}
}
