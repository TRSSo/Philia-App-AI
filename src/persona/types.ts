export interface PersonaIdentitySpec {
	roleTitle?: string;
	background?: string;
	coreValues?: string[];
	boundaries?: string[];
}

export interface PersonaVoiceSpec {
	tone?: string;
	pacing?: string;
	catchphrases?: string[];
	bannedCliches?: string[];
	maxEmojiPerTurn?: number;
}

export interface PersonaDialogueExample {
	user: string;
	assistant: string;
	scene?: "group" | "private";
}

export interface PersonaRegisterSpec {
	groupStyle?: string;
	privateStyle?: string;
	seriousTaskRule?: string;
}

export interface PersonaRecord {
	id: string;
	name: string;
	prompt: string;
	temperature: number;
	voiceEnabled: boolean;
	tagline: string;
	identity: PersonaIdentitySpec;
	voice: PersonaVoiceSpec;
	examples: PersonaDialogueExample[];
	register: PersonaRegisterSpec;
	aliases: string[];
	interestTags: string[];
	compiledHash: string;
	isBuiltin: boolean;
	updatedAt: number;
}

export interface PersonaUpsertInput {
	id?: string;
	name: string;
	prompt: string;
	temperature?: number;
	voiceEnabled?: boolean;
	tagline?: string;
	identity?: PersonaIdentitySpec;
	voice?: PersonaVoiceSpec;
	examples?: PersonaDialogueExample[];
	register?: PersonaRegisterSpec;
	aliases?: string[];
	interestTags?: string[];
	isBuiltin?: boolean;
}

export type PersonaBindingScopeType = "group" | "user" | "global";

export interface PersonaBindingRecord {
	scopeType: PersonaBindingScopeType;
	scopeId: string;
	personaId: string;
	updatedBy: string;
	updatedAt: number;
}

export interface PersonaTemplatePreset extends Omit<PersonaUpsertInput, "id"> {
	id: string;
	category: string;
}
