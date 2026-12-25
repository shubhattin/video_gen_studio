import { CaretUpDownIcon, CheckIcon } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import {
	ModelSelectorLogo,
	ModelSelectorName,
} from "#/components/ai-elements/model-selector";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "#/components/ui/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "#/components/ui/popover";
import {
	type CachedVideoModelPricing,
	groupVideoModelsByFamily,
	type LivePricingByModelId,
	MODEL_CAPABILITY_PROFILES,
	resolveVideoModelAudioPrice,
	resolveVideoModelSortPrice,
	sortVideoModelsByPrice,
	VIDEO_MODEL_FAMILY_META,
	type VideoModelId,
} from "#/lib/model-catalog";
import { cn } from "#/lib/utils";

type GatewayPricing = {
	input?: string;
	output?: string;
};

type VideoModelSelectorProps = {
	value: VideoModelId;
	onValueChange: (modelId: VideoModelId) => void;
	gatewayPricingById?: Map<string, GatewayPricing>;
	/** Live Vercel AI Gateway pricing by model id — drives cheapest-first sort. */
	livePricingById?: Map<string, CachedVideoModelPricing>;
	disabled?: boolean;
	className?: string;
};

type GroupBy = "none" | "provider";

function providerForModel(modelId: VideoModelId): string {
	const [provider] = modelId.split("/");
	if (provider === "google") return "google";
	if (provider === "alibaba") return "alibaba";
	if (provider === "bytedance") return "bytedance";
	if (provider === "kwaivgi") return "klingai";
	if (provider === "minimax") return "minimax";
	return "vercel";
}

function capabilityChips(modelId: VideoModelId) {
	const profile = MODEL_CAPABILITY_PROFILES[modelId];
	const chips: string[] = [];
	if (profile.supportsFirstFrame) chips.push("First frame");
	if (profile.supportsLastFrame) chips.push("Last frame");
	if (profile.supportsInputReferences) {
		chips.push(`Style refs ×${profile.maxInputReferences}`);
	}
	if (profile.supportsAudio) {
		chips.push(profile.audioAlwaysOn ? "Audio (always on)" : "Audio");
	}
	if (!profile.supportsAudio) chips.push("Video only");
	if (profile.supportsNegativePrompt) chips.push("Neg. prompt");
	if (profile.requiresFirstFrame) chips.push("Requires frame");
	chips.push(`${profile.maxPromptChars.toLocaleString()} chars`);
	return chips;
}

function formatUsdPerSecond(value: number | undefined) {
	if (value == null || !Number.isFinite(value)) return null;
	return `$${value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}/s`;
}

function FilterPill({
	active,
	children,
	onClick,
	disabled,
}: {
	active?: boolean;
	children: ReactNode;
	onClick?: () => void;
	disabled?: boolean;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onClick}
			onPointerDown={(event) => event.preventDefault()}
			className={cn(
				"inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition-colors",
				active
					? "border-foreground/20 bg-foreground text-background"
					: "border-border/80 bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
				disabled && "pointer-events-none opacity-60",
			)}
		>
			{children}
		</button>
	);
}

function ModelRow({
	modelId,
	value,
	onValueChange,
	onClose,
	gatewayPricingById,
	livePricingById,
	searchExtra = "",
}: {
	modelId: VideoModelId;
	value: VideoModelId;
	onValueChange: (modelId: VideoModelId) => void;
	onClose: () => void;
	gatewayPricingById?: Map<string, GatewayPricing>;
	livePricingById?: Map<string, CachedVideoModelPricing>;
	searchExtra?: string;
}) {
	const profile = MODEL_CAPABILITY_PROFILES[modelId];
	const pricing = gatewayPricingById?.get(modelId);
	const chips = capabilityChips(modelId);
	const isSelected = modelId === value;
	const durations = profile.supportedDurations;
	const live = livePricingById?.get(modelId);
	const sortPrice = resolveVideoModelSortPrice(modelId, live);
	const priceLabel = formatUsdPerSecond(sortPrice);
	const audioPriceLabel = formatUsdPerSecond(
		resolveVideoModelAudioPrice(modelId, live),
	);
	const familyLabel = VIDEO_MODEL_FAMILY_META[profile.family].label;

	return (
		<CommandItem
			value={`${profile.displayName} ${modelId} ${familyLabel} ${profile.family} ${profile.description} ${chips.join(" ")} ${searchExtra}`}
			onSelect={() => {
				onValueChange(modelId);
				onClose();
			}}
			className="items-start gap-2 px-2.5 py-2"
		>
			<ModelSelectorLogo
				provider={providerForModel(modelId)}
				className="mt-0.5 size-3.5 shrink-0"
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<span className="flex flex-wrap items-center gap-1.5">
					<ModelSelectorName className="text-sm font-medium">
						{profile.displayName}
					</ModelSelectorName>
					{priceLabel ? (
						<Badge
							variant="secondary"
							className="h-5 px-1.5 text-[10px] font-normal"
						>
							{priceLabel}
							{audioPriceLabel && audioPriceLabel !== priceLabel
								? ` · ${audioPriceLabel} audio`
								: ""}
						</Badge>
					) : null}
					{isSelected ? (
						<Badge
							variant="outline"
							className="h-5 px-1.5 text-[10px] font-normal"
						>
							Selected
						</Badge>
					) : null}
				</span>
				<span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
					{profile.description}
				</span>
				<span className="flex flex-wrap gap-1">
					{chips.map((chip) => (
						<Badge
							key={chip}
							variant="outline"
							className="h-5 px-1.5 text-[10px] font-normal"
						>
							{chip}
						</Badge>
					))}
				</span>
				<span className="text-[11px] leading-none text-muted-foreground">
					{profile.aspectRatios.slice(0, 4).join(" · ")}
					{profile.aspectRatios.length > 4 ? "…" : ""}
					{" · "}
					{profile.resolutions.join(" · ")}
					{" · "}
					{durations[0]}–{durations[durations.length - 1]}s
				</span>
				<span className="text-[11px] leading-none text-muted-foreground">
					{pricing?.output
						? `Pricing ref: ${pricing.output}`
						: profile.pricingNotes}
				</span>
			</span>
			<CheckIcon
				className={cn(
					"mt-0.5 size-3.5 shrink-0",
					isSelected ? "opacity-100" : "opacity-0",
				)}
			/>
		</CommandItem>
	);
}

export function VideoModelSelector({
	value,
	onValueChange,
	gatewayPricingById,
	livePricingById,
	disabled,
	className,
}: VideoModelSelectorProps) {
	const [open, setOpen] = useState(false);
	const [groupBy, setGroupBy] = useState<GroupBy>("none");
	const [search, setSearch] = useState("");

	const pricingByModelId = useMemo(() => {
		if (!livePricingById || livePricingById.size === 0) {
			return undefined;
		}
		const record: LivePricingByModelId = {};
		for (const [id, pricing] of livePricingById) {
			record[id] = pricing;
		}
		return record;
	}, [livePricingById]);

	const flatSorted = useMemo(
		() => sortVideoModelsByPrice(undefined, pricingByModelId),
		[pricingByModelId],
	);

	const groupedModels = useMemo(
		() => groupVideoModelsByFamily(undefined, pricingByModelId),
		[pricingByModelId],
	);

	const normalizedSearch = search.trim().toLowerCase();
	const matchesModel = useMemo(() => {
		if (!normalizedSearch) return () => true;
		return (modelId: VideoModelId, extra = "") => {
			const profile = MODEL_CAPABILITY_PROFILES[modelId];
			const chips = capabilityChips(modelId).join(" ");
			const familyLabel = VIDEO_MODEL_FAMILY_META[profile.family].label;
			const haystack =
				`${profile.displayName} ${modelId} ${familyLabel} ${profile.family} ${profile.description} ${chips} ${extra}`.toLowerCase();
			return haystack.includes(normalizedSearch);
		};
	}, [normalizedSearch]);

	const filteredFlatSorted = useMemo(
		() => flatSorted.filter((id) => matchesModel(id)),
		[flatSorted, matchesModel],
	);

	const filteredGroupedModels = useMemo(
		() =>
			groupedModels
				.map((group) => ({
					...group,
					modelIds: group.modelIds.filter((id) =>
						matchesModel(id, group.label),
					),
				}))
				.filter((group) => group.modelIds.length > 0),
		[groupedModels, matchesModel],
	);

	const selected = MODEL_CAPABILITY_PROFILES[value];
	const selectedPricing = gatewayPricingById?.get(value);

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setSearch("");
			}}
		>
			<PopoverTrigger
				render={
					<Button
						type="button"
						variant="outline"
						disabled={disabled}
						aria-expanded={open}
						className={cn(
							"h-auto min-h-11 w-full justify-between gap-3 px-3 py-2.5 text-left font-normal",
							className,
						)}
					/>
				}
			>
				<span className="flex min-w-0 flex-1 items-center gap-2.5">
					<ModelSelectorLogo
						provider={providerForModel(value)}
						className="size-4 shrink-0"
					/>
					<span className="flex min-w-0 flex-col gap-0.5">
						<span className="truncate text-sm font-medium">
							{selected.displayName}
						</span>
						<span className="truncate text-xs text-muted-foreground">
							{VIDEO_MODEL_FAMILY_META[selected.family].label} ·{" "}
							{selected.resolutions.join(" · ")} ·{" "}
							{selected.supportedDurations[0]}–
							{selected.supportedDurations.at(-1)}s
							{selected.supportsAudio ? " · audio" : " · video only"}
						</span>
					</span>
				</span>
				<CaretUpDownIcon className="size-4 shrink-0 opacity-50" />
			</PopoverTrigger>
			<PopoverContent
				align="start"
				sideOffset={6}
				className="w-(--anchor-width) min-w-80 max-w-xl gap-0 overflow-hidden p-0"
			>
				<div className="flex flex-col gap-2 border-b border-border/80 px-3 py-2">
					<div className="flex flex-wrap items-center gap-2">
						<span className="w-14 shrink-0 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
							Group by
						</span>
						<div className="flex flex-wrap gap-1.5">
							<FilterPill
								active={groupBy === "none"}
								onClick={() => setGroupBy("none")}
							>
								None
							</FilterPill>
							<FilterPill
								active={groupBy === "provider"}
								onClick={() => setGroupBy("provider")}
							>
								Provider
							</FilterPill>
						</div>
					</div>
				</div>

				<Command
					shouldFilter={false}
					className="rounded-none! border-0 shadow-none"
				>
					<CommandInput
						placeholder="Search models…"
						value={search}
						onValueChange={setSearch}
					/>
					<CommandList className="max-h-72">
						<CommandEmpty>No models found.</CommandEmpty>
						{groupBy === "none" ? (
							<CommandGroup heading="Cheapest first">
								{filteredFlatSorted.map((modelId) => (
									<ModelRow
										key={modelId}
										modelId={modelId}
										value={value}
										onValueChange={onValueChange}
										onClose={() => setOpen(false)}
										gatewayPricingById={gatewayPricingById}
										livePricingById={livePricingById}
									/>
								))}
							</CommandGroup>
						) : (
							filteredGroupedModels.map((group) => (
								<CommandGroup key={group.family} heading={group.label}>
									{group.modelIds.map((modelId) => (
										<ModelRow
											key={modelId}
											modelId={modelId}
											value={value}
											onValueChange={onValueChange}
											onClose={() => setOpen(false)}
											gatewayPricingById={gatewayPricingById}
											livePricingById={livePricingById}
											searchExtra={group.label}
										/>
									))}
								</CommandGroup>
							))
						)}
					</CommandList>
				</Command>
				{selectedPricing?.output || selected.pricingNotes ? (
					<div className="border-t border-border/80 px-3 py-2 text-xs text-muted-foreground">
						{selectedPricing?.output || selected.pricingNotes ? (
							<>
								Current:{" "}
								{selectedPricing?.output
									? `pricing ref ${selectedPricing.output}`
									: selected.pricingNotes}
							</>
						) : null}
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
