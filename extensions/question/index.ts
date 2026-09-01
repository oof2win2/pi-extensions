/**
 * Question Tool
 *
 * Ask the user a short batch of questions and get answers back in one tool
 * result. Each question may offer options (the user can still type a custom
 * answer via a "Type something." entry) or be free-text (no list shown).
 *
 * Questions are presented one at a time. Pressing Esc cancels the *entire*
 * batch: the tool returns whatever answers were collected so far plus a
 * `cancelled: true` flag. Un-reached questions get `null` answers.
 *
 * Schema
 * ------
 *   question({
 *     questions: [
 *       { id, question, options?: [{ label, description? }] }
 *     ]
 *   })
 *   → { answers: { <id>: <answer> }, cancelled?: true }
 *
 *   - `id`        stable key for the answer in the returned map
 *   - `question`  prompt text
 *   - `options`   optional choices; omit (or empty) for a free-text question.
 *                 When present, the user can still type a custom answer.
 *
 * Only works in TUI mode (custom dialog). In non-interactive modes it returns
 * an error result instead of hanging.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface OptionWithDesc {
	label: string;
	description?: string;
}

type DisplayOption = OptionWithDesc & { isOther?: boolean };

/** What one question returns: the answer plus whether it was typed by hand. */
interface QuestionAnswer {
	answer: string;
	wasCustom: boolean;
}

interface QuestionDetails {
	answers: Record<string, string | null>;
	cancelled: boolean;
}

const OptionSchema = Type.Object({
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below the label" })),
});

const QuestionSchema = Type.Object({
	id: Type.String({
		description: "Stable identifier for this question; used as the key in the answers map",
	}),
	question: Type.String({ description: "The question to ask the user" }),
	options: Type.Optional(
		Type.Array(OptionSchema, {
			description:
				"Choice options. Omit (or leave empty) for a free-text question. When present, the user can still type a custom answer.",
		}),
	),
});

const QuestionParams = Type.Object({
	questions: Type.Array(QuestionSchema, {
		description: "A short batch of questions to ask the user, in order",
	}),
});

/**
 * Build the custom-UI callback for a single question.
 * `options` of null/empty → free-text only (no list). Otherwise a list with a
 * trailing "Type something." entry that drops into an inline editor.
 *
 * Resolves to { answer, wasCustom } or null when the user cancels (Esc).
 */
function questionComponent(opts: {
	question: string;
	options: OptionWithDesc[] | null;
	index: number;
	total: number;
}) {
	const { question, index, total } = opts;
	const options = opts.options && opts.options.length > 0 ? opts.options : null;

	return (
		tui: any,
		theme: any,
		_kb: any,
		done: (result: QuestionAnswer | null) => void,
	) => {
		const hasOptions = options !== null;
		const allOptions: DisplayOption[] = hasOptions
			? [...(options as OptionWithDesc[]), { label: "Type something.", isOther: true }]
			: [];

		let optionIndex = 0;
		// Free-text questions start in edit mode; choice questions start on the list.
		let editMode = !hasOptions;
		let cachedLines: string[] | undefined;

		const editorTheme: EditorTheme = {
			borderColor: (s: string) => theme.fg("accent", s),
			selectList: {
				selectedPrefix: (t: string) => theme.fg("accent", t),
				selectedText: (t: string) => theme.fg("accent", t),
				description: (t: string) => theme.fg("muted", t),
				scrollInfo: (t: string) => theme.fg("dim", t),
				noMatch: (t: string) => theme.fg("warning", t),
			},
		};
		const editor = new Editor(tui, editorTheme);

		editor.onSubmit = (value: string) => {
			const trimmed = value.trim();
			if (trimmed) {
				done({ answer: trimmed, wasCustom: true });
			} else if (hasOptions) {
				// Empty submit in a choice question: back out to the list.
				editMode = false;
				editor.setText("");
				refresh();
			}
			// Free-text question with empty submit: ignore (don't allow blank).
		};

		function refresh() {
			cachedLines = undefined;
			tui.requestRender();
		}

		function handleInput(data: string) {
			if (editMode) {
				if (matchesKey(data, Key.escape)) {
					if (hasOptions) {
						// Escape from editor → back to options.
						editMode = false;
						editor.setText("");
						refresh();
						return;
					}
					// Free-text question: Escape cancels.
					done(null);
					return;
				}
				editor.handleInput(data);
				refresh();
				return;
			}

			if (matchesKey(data, Key.up)) {
				optionIndex = Math.max(0, optionIndex - 1);
				refresh();
				return;
			}
			if (matchesKey(data, Key.down)) {
				optionIndex = Math.min(allOptions.length - 1, optionIndex + 1);
				refresh();
				return;
			}

			if (matchesKey(data, Key.enter)) {
				const selected = allOptions[optionIndex];
				if (selected.isOther) {
					editMode = true;
					refresh();
				} else {
					done({ answer: selected.label, wasCustom: false });
				}
				return;
			}

			if (matchesKey(data, Key.escape)) {
				done(null);
			}
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;

			const lines: string[] = [];
			const add = (s: string) => lines.push(truncateToWidth(s, width));

			add(theme.fg("accent", "─".repeat(width)));
			add(theme.fg("dim", ` Question ${index} of ${total}`));
			add(theme.fg("text", ` ${question}`));
			lines.push("");

			for (let i = 0; i < allOptions.length; i++) {
				const opt = allOptions[i];
				const selected = i === optionIndex;
				const isOther = opt.isOther === true;
				const prefix = selected ? theme.fg("accent", "> ") : "  ";

				if (isOther && editMode) {
					add(prefix + theme.fg("accent", `${i + 1}. ${opt.label} ✎`));
				} else if (selected) {
					add(prefix + theme.fg("accent", `${i + 1}. ${opt.label}`));
				} else {
					add(`  ${theme.fg("text", `${i + 1}. ${opt.label}`)}`);
				}

				if (opt.description) {
					add(`     ${theme.fg("muted", opt.description)}`);
				}
			}

			if (editMode) {
				lines.push("");
				add(theme.fg("muted", " Your answer:"));
				for (const line of editor.render(width - 2)) {
					add(` ${line}`);
				}
			}

			lines.push("");
			if (editMode) {
				add(theme.fg("dim", " Enter to submit • Esc to go back"));
			} else {
				add(theme.fg("dim", " ↑↓ navigate • Enter to select • Esc to cancel"));
			}
			add(theme.fg("accent", "─".repeat(width)));

			cachedLines = lines;
			return lines;
		}

		return {
			render,
			invalidate: () => {
				cachedLines = undefined;
			},
			handleInput,
		};
	};
}

export default function question(pi: ExtensionAPI) {
	pi.registerTool({
		name: "question",
		label: "Question",
		description:
			"Ask the user a short batch of questions and get the answers back in one result. " +
			"Each question may offer options (the user can still type a custom answer) or be free-text. " +
			"Use when you need clarification you cannot infer from the repo. Keep it to one focused batch.",
		promptSnippet: "Ask the user a short batch of questions",
		promptGuidelines: [
			"Use question to ask the user a focused batch of questions only when you cannot infer the answer from the repo; keep it to one short batch and let the user type custom answers.",
		],
		parameters: QuestionParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const total = params.questions.length;

			if (total === 0) {
				return {
					content: [{ type: "text" as const, text: "Error: No questions provided" }],
					details: { answers: {}, cancelled: false } as QuestionDetails,
				};
			}

			// Dedupe-check ids up front so answers map back cleanly.
			const seen = new Set<string>();
			for (const q of params.questions) {
				if (seen.has(q.id)) {
					return {
						content: [
							{ type: "text" as const, text: `Error: duplicate question id "${q.id}"` },
						],
						details: { answers: {}, cancelled: false } as QuestionDetails,
					};
				}
				seen.add(q.id);
			}

			if (ctx.mode !== "tui") {
				return {
					content: [
						{
							type: "text" as const,
							text: "Error: the question tool needs an interactive TUI; cannot ask in this mode.",
						},
					],
					details: {
						answers: Object.fromEntries(params.questions.map((q) => [q.id, null])),
						cancelled: false,
					} as QuestionDetails,
				};
			}

			const answers: Record<string, string | null> = {};
			let answered = 0;

			for (let i = 0; i < total; i++) {
				const q = params.questions[i];
				const result = await ctx.ui.custom<QuestionAnswer | null>(
					questionComponent({
						question: q.question,
						options: (q.options as OptionWithDesc[] | undefined) ?? null,
						index: i + 1,
						total,
					}) as any,
				);

				if (result === null) {
					// Cancelled: fill the rest with null and stop.
					for (let j = i; j < total; j++) answers[params.questions[j].id] = null;
					const lines = [`User cancelled after ${answered} of ${total} question(s).`];
					if (answered > 0) {
						lines.push("Answers so far:");
						for (const [id, ans] of Object.entries(answers)) {
							if (ans !== null) lines.push(`- ${id}: ${ans}`);
						}
					}
					return {
						content: [{ type: "text" as const, text: lines.join("\n") }],
						details: { answers, cancelled: true } as QuestionDetails,
					};
				}

				answers[q.id] = result.answer;
				answered++;
			}

			const lines = [`Answered ${total} question(s):`];
			for (const q of params.questions) {
				lines.push(`- ${q.id}: ${answers[q.id]}`);
			}
			return {
				content: [{ type: "text" as const, text: lines.join("\n") }],
				details: { answers, cancelled: false } as QuestionDetails,
			};
		},

		renderCall(args, theme, _context) {
			const questions = Array.isArray(args.questions) ? args.questions : [];
			let text = theme.fg("toolTitle", theme.bold("question ")) + theme.fg("muted", `${questions.length} question(s)`);
			for (const q of questions) {
				const label = q?.question ?? "(no question)";
				const opts: OptionWithDesc[] = Array.isArray(q?.options) ? q.options : [];
				const optLabels = [...opts.map((o) => o.label), "Type something."].map((o, i) => `${i + 1}. ${o}`);
				text += `\n${theme.fg("text", `  ${q?.id ?? "?"}: ${label}`)}`;
				if (optLabels.length > 1) {
					text += `\n${theme.fg("dim", `    Options: ${optLabels.join(", ")}`)}`;
				} else {
					text += `\n${theme.fg("dim", "    (free text)")}`;
				}
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if (details.cancelled) {
				const answered = Object.values(details.answers).filter((a) => a !== null).length;
				const total = Object.keys(details.answers).length;
				return new Text(theme.fg("warning", `✗ Cancelled (${answered}/${total} answered)`), 0, 0);
			}

			const entries = Object.entries(details.answers).filter(([, a]) => a !== null);
			return new Text(theme.fg("success", `✓ ${entries.length} answer(s)`), 0, 0);
		},
	});
}
