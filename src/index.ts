// Parser
export { parseDefineXML } from './parser';

// Serializer
export {
	exportDefineXML,
	serializeDefineXML,
	type DefineType,
	type ChangeType,
	type ItemType,
	type ChangeRecord,
	type ChangesForDefineType
} from './serializer';

// Re-export types from cdisc-types for convenience
export type {
	ParsedDefineXML,
	Study,
	MetaData,
	Standard,
	ItemGroup,
	ItemDef,
	ItemRef,
	CodeList,
	CodeListItem,
	Method,
	Comment,
	Document,
	ValueListDef,
	WhereClauseDef,
	RangeCheck,
	AnalysisResult,
	Dictionary,
	ComparatorType
} from 'cdisc-types/define-xml';
