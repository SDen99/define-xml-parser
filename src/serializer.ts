import type { CodeListItem, RangeCheck } from 'cdisc-types/define-xml';

/**
 * Define-XML serializer: the inverse of parser.ts.
 *
 * Design: re-parse the ORIGINAL raw XML text into a fresh DOM, then surgically patch only
 * the elements referenced by tracked changes (found by OID), leaving everything else
 * byte-faithful. This avoids rebuilding a full Define-XML document from the lossy,
 * display-oriented ParsedDefineXML object, which is missing schema detail (namespaces,
 * FileOID, full Origin/Alias structures, etc.) needed for a schema-valid document.
 *
 * Element/attribute mappings and insertion ordering below are verified against the
 * normative CDISC schemas vendored in ref/schema/ (cdisc-define-2.1, cdisc-odm-1.3.2),
 * not inferred from sample files.
 */

export type DefineType = 'adam' | 'sdtm';
export type ChangeType = 'MODIFIED' | 'ADDED' | 'DELETED';

export type ItemType =
	| 'codelists'
	| 'variables'
	| 'datasets'
	| 'methods'
	| 'comments'
	| 'valuelists'
	| 'whereclauses'
	| 'standards'
	| 'dictionaries'
	| 'documents'
	| 'analysisresults';

export interface ChangeRecord {
	type: ChangeType;
	changes: Record<string, unknown>;
	timestamp?: string;
	originalValues?: Record<string, unknown>;
}

export type ChangesForDefineType = Partial<Record<ItemType, Record<string, ChangeRecord>>>;

interface SerializerContext {
	xmlDoc: Document;
	defNS: string;
	odmNS: string;
	metaDataVersion: Element;
}

// Verified from cdisc-define-2.1/define-extension.xsd's xs:redefine of MetaDataVersion,
// combined with cdisc-odm-1.3.2/ODM1-3-2-foundation.xsd's base ODMcomplexTypeDefinition-MetaDataVersion.
const METADATA_VERSION_ORDER = [
	'Standards',
	'AnnotatedCRF',
	'SupplementalDoc',
	'ValueListDef',
	'WhereClauseDef',
	'Protocol',
	'StudyEventDef',
	'FormDef',
	'ItemGroupDef',
	'ItemDef',
	'CodeList',
	'ImputationMethod',
	'Presentation',
	'ConditionDef',
	'MethodDef',
	'CommentDef',
	'leaf'
];

const ITEM_GROUP_DEF_ORDER = ['Description', 'ItemRef', 'Alias', 'Class', 'leaf'];
const VALUE_LIST_DEF_ORDER = ['Description', 'ItemRef'];
const ITEM_DEF_ORDER = [
	'Description',
	'Question',
	'ExternalQuestion',
	'MeasurementUnitRef',
	'RangeCheck',
	'CodeListRef',
	'Role',
	'Alias',
	'Origin',
	'ValueListRef'
];
const METHOD_DEF_ORDER = ['Description', 'FormalExpression', 'Alias', 'DocumentRef'];
const COMMENT_DEF_ORDER = ['Description', 'DocumentRef'];
const CODE_LIST_ORDER = [
	'Description',
	'CodeListItem',
	'ExternalCodeList',
	'EnumeratedItem',
	'Alias'
];

///////////////////////////////////////////////////////////////////////
// Entry points
///////////////////////////////////////////////////////////////////////

export function exportDefineXML(
	rawXml: string,
	defineType: DefineType,
	changes: ChangesForDefineType
): string {
	const parser = new DOMParser();
	const xmlDoc = parser.parseFromString(rawXml, 'application/xml');

	const parseErrors = xmlDoc.getElementsByTagName('parsererror');
	if (parseErrors.length > 0) {
		throw new Error(`XML parsing error: ${parseErrors[0].textContent || 'Unknown parsing error'}`);
	}

	const defNS = xmlDoc.documentElement.getAttributeNS('http://www.w3.org/2000/xmlns/', 'def');
	if (!defNS) {
		throw new Error("Required namespace 'def' not found in XML");
	}
	const odmNS = xmlDoc.documentElement.namespaceURI;
	if (!odmNS) {
		throw new Error('Root ODM element has no namespace');
	}

	const metaDataVersion = xmlDoc.querySelector('MetaDataVersion');
	if (!metaDataVersion) {
		throw new Error("Required element 'MetaDataVersion' not found");
	}

	const ctx: SerializerContext = { xmlDoc, defNS, odmNS, metaDataVersion };

	if (changes.variables) applyItemDefChanges(ctx, changes.variables);
	if (changes.datasets) applyItemGroupDefChanges(ctx, changes.datasets);
	if (changes.methods) applyMethodDefChanges(ctx, changes.methods);
	if (changes.comments) applyCommentDefChanges(ctx, changes.comments);
	if (changes.codelists) applyCodeListChanges(ctx, changes.codelists);
	if (changes.whereclauses) applyWhereClauseDefChanges(ctx, changes.whereclauses);
	if (changes.valuelists) applyValueListDefChanges(ctx, changes.valuelists);

	return serializeDefineXML(xmlDoc);
}

export function serializeDefineXML(xmlDoc: Document): string {
	const serialized = new XMLSerializer().serializeToString(xmlDoc);
	if (serialized.startsWith('<?xml')) return serialized;
	return `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
}

///////////////////////////////////////////////////////////////////////
// Shared DOM helpers
///////////////////////////////////////////////////////////////////////

function findMetaDataVersionChild(mdv: Element, tagName: string, oid: string): Element | null {
	for (const child of Array.from(mdv.children)) {
		if (child.localName === tagName && child.getAttribute('OID') === oid) {
			return child;
		}
	}
	return null;
}

function removeMetaDataVersionChild(ctx: SerializerContext, tagName: string, oid: string) {
	const el = findMetaDataVersionChild(ctx.metaDataVersion, tagName, oid);
	if (el) ctx.metaDataVersion.removeChild(el);
}

function createBareOdmElement(ctx: SerializerContext, localName: string, oid: string): Element {
	const el = ctx.xmlDoc.createElementNS(ctx.odmNS, localName);
	el.setAttribute('OID', oid);
	return el;
}

function createBareDefElement(ctx: SerializerContext, localName: string, oid: string): Element {
	const el = ctx.xmlDoc.createElementNS(ctx.defNS, `def:${localName}`);
	el.setAttribute('OID', oid);
	return el;
}

/** Insert `newChild` among `parent`'s children per `orderList` (matched by localName, prefix-agnostic):
 *  after the last existing child with the same localName, else before the first child whose
 *  localName sorts later in orderList, else at the end. */
function insertChildInOrder(parent: Element, newChild: Element, orderList: string[]) {
	const localName = newChild.localName;
	const idx = orderList.indexOf(localName);
	const children = Array.from(parent.children);

	let lastSameTag: Element | null = null;
	let insertBefore: Element | null = null;
	for (const child of children) {
		if (child.localName === localName) {
			lastSameTag = child;
		} else if (insertBefore === null && idx >= 0 && orderList.indexOf(child.localName) > idx) {
			insertBefore = child;
		}
	}

	if (lastSameTag) {
		parent.insertBefore(newChild, lastSameTag.nextSibling);
	} else {
		parent.insertBefore(newChild, insertBefore);
	}
}

function setOrRemoveAttr(el: Element, name: string, value: unknown) {
	if (value === null || value === undefined || value === '') {
		el.removeAttribute(name);
	} else {
		el.setAttribute(name, String(value));
	}
}

function setOrRemoveYesAttr(el: Element, name: string, value: unknown) {
	if (value === true) {
		el.setAttribute(name, 'Yes');
	} else {
		el.removeAttribute(name);
	}
}

function findChild(parent: Element, localName: string): Element | undefined {
	return Array.from(parent.children).find((c) => c.localName === localName);
}

/** Set/create/remove a `<wrapperLocalName><TranslatedText>text</TranslatedText></wrapperLocalName>`
 *  child (e.g. Description, used by ItemDef/MethodDef/CommentDef/ItemGroupDef/ValueListDef/Origin). */
function setTranslatedTextChild(
	ctx: SerializerContext,
	parent: Element,
	wrapperLocalName: string,
	orderList: string[],
	text: string | null | undefined
) {
	const existingWrapper = findChild(parent, wrapperLocalName);
	if (!text) {
		if (existingWrapper) parent.removeChild(existingWrapper);
		return;
	}

	let wrapper = existingWrapper;
	if (!wrapper) {
		wrapper = ctx.xmlDoc.createElementNS(ctx.odmNS, wrapperLocalName);
		insertChildInOrder(parent, wrapper, orderList);
	}

	let translatedText = findChild(wrapper, 'TranslatedText');
	if (!translatedText) {
		translatedText = ctx.xmlDoc.createElementNS(ctx.odmNS, 'TranslatedText');
		translatedText.setAttribute('xml:lang', 'en');
		wrapper.appendChild(translatedText);
	}
	translatedText.textContent = text;
}

interface ItemRefLike {
	OID: string | null;
	Mandatory?: string | null;
	OrderNumber?: string | null;
	MethodOID?: string | null;
	Role?: string | null;
	KeySequence?: string | null;
	RoleCodeListOID?: string | null;
	WhereClauseOID?: string | null;
}

/** Whole-array replace of <ItemRef> children, shared by ItemGroupDef and ValueListDef. */
function replaceItemRefChildren(
	ctx: SerializerContext,
	parent: Element,
	itemRefs: ItemRefLike[],
	orderList: string[]
) {
	Array.from(parent.children)
		.filter((c) => c.localName === 'ItemRef')
		.forEach((c) => parent.removeChild(c));

	const idx = orderList.indexOf('ItemRef');
	const anchor =
		Array.from(parent.children).find((c) => orderList.indexOf(c.localName) > idx) ?? null;

	for (const ir of itemRefs) {
		const el = ctx.xmlDoc.createElementNS(ctx.odmNS, 'ItemRef');
		setOrRemoveAttr(el, 'ItemOID', ir.OID);
		setOrRemoveAttr(el, 'Mandatory', ir.Mandatory);
		setOrRemoveAttr(el, 'OrderNumber', ir.OrderNumber);
		setOrRemoveAttr(el, 'MethodOID', ir.MethodOID);
		setOrRemoveAttr(el, 'Role', ir.Role);
		setOrRemoveAttr(el, 'KeySequence', ir.KeySequence);
		setOrRemoveAttr(el, 'RoleCodeListOID', ir.RoleCodeListOID);
		if (ir.WhereClauseOID) {
			const wcRef = ctx.xmlDoc.createElementNS(ctx.defNS, 'def:WhereClauseRef');
			wcRef.setAttribute('WhereClauseOID', ir.WhereClauseOID);
			el.appendChild(wcRef);
		}
		parent.insertBefore(el, anchor);
	}
}

///////////////////////////////////////////////////////////////////////
// ItemDef (variables)
///////////////////////////////////////////////////////////////////////

function ensureOrigin(ctx: SerializerContext, itemDefEl: Element): Element {
	let origin = findChild(itemDefEl, 'Origin');
	if (!origin) {
		origin = ctx.xmlDoc.createElementNS(ctx.defNS, 'def:Origin');
		insertChildInOrder(itemDefEl, origin, ITEM_DEF_ORDER);
	}
	return origin;
}

function setValueListRef(ctx: SerializerContext, itemDefEl: Element, valueListOID: unknown) {
	const existing = findChild(itemDefEl, 'ValueListRef');
	if (!valueListOID) {
		if (existing) itemDefEl.removeChild(existing);
		return;
	}
	let ref = existing;
	if (!ref) {
		ref = ctx.xmlDoc.createElementNS(ctx.defNS, 'def:ValueListRef');
		insertChildInOrder(itemDefEl, ref, ITEM_DEF_ORDER);
	}
	ref.setAttribute('ValueListOID', String(valueListOID));
}

function setCodeListRef(ctx: SerializerContext, itemDefEl: Element, codeListOID: unknown) {
	const existing = findChild(itemDefEl, 'CodeListRef');
	if (!codeListOID) {
		if (existing) itemDefEl.removeChild(existing);
		return;
	}
	let ref = existing;
	if (!ref) {
		ref = ctx.xmlDoc.createElementNS(ctx.odmNS, 'CodeListRef');
		insertChildInOrder(itemDefEl, ref, ITEM_DEF_ORDER);
	}
	ref.setAttribute('CodeListOID', String(codeListOID));
}

function applyItemDefFieldChanges(
	ctx: SerializerContext,
	el: Element,
	changes: Record<string, unknown>
) {
	for (const [field, value] of Object.entries(changes)) {
		switch (field) {
			case 'Name':
			case 'SASFieldName':
			case 'DataType':
			case 'Length':
			case 'SignificantDigits':
				setOrRemoveAttr(el, field, value);
				break;
			case 'DisplayFormat':
				setOrRemoveAttr(el, 'def:DisplayFormat', value);
				break;
			case 'CommentOID':
				setOrRemoveAttr(el, 'def:CommentOID', value);
				break;
			case 'Description':
				setTranslatedTextChild(
					ctx,
					el,
					'Description',
					ITEM_DEF_ORDER,
					value as string | null | undefined
				);
				break;
			case 'Origin':
				setTranslatedTextChild(
					ctx,
					ensureOrigin(ctx, el),
					'Description',
					['Description', 'DocumentRef'],
					value as string | null | undefined
				);
				break;
			case 'OriginType':
				setOrRemoveAttr(ensureOrigin(ctx, el), 'Type', value);
				break;
			case 'OriginSource':
				setOrRemoveAttr(ensureOrigin(ctx, el), 'Source', value);
				break;
			case 'CodeListOID':
				setCodeListRef(ctx, el, value);
				break;
			case 'ValueListOID':
				setValueListRef(ctx, el, value);
				break;
			// Other ItemDef fields (HasNoData, AssignedValue, Common, Pages, DeveloperNotes) have
			// no editor UI call sites (see field audit) and are intentionally left unhandled.
			default:
				break;
		}
	}
}

function applyItemDefChanges(ctx: SerializerContext, changesByOid: Record<string, ChangeRecord>) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'ItemDef', oid);
			continue;
		}
		let el = findMetaDataVersionChild(ctx.metaDataVersion, 'ItemDef', oid);
		if (!el) {
			if (record.type !== 'ADDED') {
				console.warn(`[DefineXML export] ItemDef ${oid} not found; skipping change`);
				continue;
			}
			el = createBareOdmElement(ctx, 'ItemDef', oid);
			insertChildInOrder(ctx.metaDataVersion, el, METADATA_VERSION_ORDER);
		}
		applyItemDefFieldChanges(ctx, el, record.changes);
	}
}

///////////////////////////////////////////////////////////////////////
// ItemGroupDef (datasets) — MODIFIED/DELETED only, no UI creates new datasets
///////////////////////////////////////////////////////////////////////

function applyItemGroupDefFieldChanges(
	ctx: SerializerContext,
	el: Element,
	changes: Record<string, unknown>
) {
	for (const [field, value] of Object.entries(changes)) {
		switch (field) {
			case 'Name':
			case 'SASDatasetName':
			case 'Repeating':
			case 'Purpose':
				setOrRemoveAttr(el, field, value);
				break;
			case 'Description':
				setTranslatedTextChild(
					ctx,
					el,
					'Description',
					ITEM_GROUP_DEF_ORDER,
					value as string | null | undefined
				);
				break;
			case 'ItemRefs':
				replaceItemRefChildren(ctx, el, value as ItemRefLike[], ITEM_GROUP_DEF_ORDER);
				break;
			default:
				break;
		}
	}
}

function applyItemGroupDefChanges(
	ctx: SerializerContext,
	changesByOid: Record<string, ChangeRecord>
) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'ItemGroupDef', oid);
			continue;
		}
		const el = findMetaDataVersionChild(ctx.metaDataVersion, 'ItemGroupDef', oid);
		if (!el) {
			console.warn(`[DefineXML export] ItemGroupDef ${oid} not found; skipping change`);
			continue;
		}
		applyItemGroupDefFieldChanges(ctx, el, record.changes);
	}
}

///////////////////////////////////////////////////////////////////////
// MethodDef (methods) — MODIFIED/DELETED only
///////////////////////////////////////////////////////////////////////

function ensureMethodDocumentRef(ctx: SerializerContext, methodEl: Element): Element {
	let docRef = findChild(methodEl, 'DocumentRef');
	if (!docRef) {
		docRef = ctx.xmlDoc.createElementNS(ctx.defNS, 'def:DocumentRef');
		insertChildInOrder(methodEl, docRef, METHOD_DEF_ORDER);
	}
	return docRef;
}

function setMethodDocument(ctx: SerializerContext, methodEl: Element, leafID: unknown) {
	if (!leafID) {
		const existing = findChild(methodEl, 'DocumentRef');
		if (existing) methodEl.removeChild(existing);
		return;
	}
	ensureMethodDocumentRef(ctx, methodEl).setAttribute('leafID', String(leafID));
}

function setMethodPages(ctx: SerializerContext, methodEl: Element, pageRefs: unknown) {
	if (!pageRefs) {
		const docRef = findChild(methodEl, 'DocumentRef');
		const pdfRef = docRef && findChild(docRef, 'PDFPageRef');
		if (docRef && pdfRef) docRef.removeChild(pdfRef);
		return;
	}
	const docRef = ensureMethodDocumentRef(ctx, methodEl);
	let pdfRef = findChild(docRef, 'PDFPageRef');
	if (!pdfRef) {
		pdfRef = ctx.xmlDoc.createElementNS(ctx.defNS, 'def:PDFPageRef');
		// 'Type' is required by schema (def:PDFPageType: NamedDestination|PhysicalRef); the editor UI only
		// ever supplies raw page numbers, so PhysicalRef is the correct default here.
		pdfRef.setAttribute('Type', 'PhysicalRef');
		docRef.appendChild(pdfRef);
	}
	pdfRef.setAttribute('PageRefs', String(pageRefs));
}

function ensureFormalExpression(ctx: SerializerContext, methodEl: Element): Element {
	let fe = findChild(methodEl, 'FormalExpression');
	if (!fe) {
		fe = ctx.xmlDoc.createElementNS(ctx.odmNS, 'FormalExpression');
		insertChildInOrder(methodEl, fe, METHOD_DEF_ORDER);
	}
	return fe;
}

function setFormalExpression(ctx: SerializerContext, methodEl: Element, text: unknown) {
	if (!text) {
		const existing = findChild(methodEl, 'FormalExpression');
		if (existing) methodEl.removeChild(existing);
		return;
	}
	ensureFormalExpression(ctx, methodEl).textContent = String(text);
}

function setFormalExpressionContext(ctx: SerializerContext, methodEl: Element, context: unknown) {
	const existing = findChild(methodEl, 'FormalExpression');
	if (!context) {
		existing?.removeAttribute('Context');
		return;
	}
	ensureFormalExpression(ctx, methodEl).setAttribute('Context', String(context));
}

function applyMethodDefFieldChanges(
	ctx: SerializerContext,
	el: Element,
	changes: Record<string, unknown>
) {
	for (const [field, value] of Object.entries(changes)) {
		switch (field) {
			case 'Name':
			case 'Type':
				setOrRemoveAttr(el, field, value);
				break;
			case 'Description':
				if (!value) {
					console.warn(
						`[DefineXML export] MethodDef ${el.getAttribute('OID')}: Description is required, skipping removal`
					);
					break;
				}
				setTranslatedTextChild(
					ctx,
					el,
					'Description',
					METHOD_DEF_ORDER,
					value as string | null | undefined
				);
				break;
			case 'Document':
				setMethodDocument(ctx, el, value);
				break;
			case 'Pages':
				setMethodPages(ctx, el, value);
				break;
			case 'FormalExpression':
				setFormalExpression(ctx, el, value);
				break;
			case 'FormalExpressionContext':
				setFormalExpressionContext(ctx, el, value);
				break;
			default:
				break;
		}
	}
}

function applyMethodDefChanges(ctx: SerializerContext, changesByOid: Record<string, ChangeRecord>) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'MethodDef', oid);
			continue;
		}
		const el = findMetaDataVersionChild(ctx.metaDataVersion, 'MethodDef', oid);
		if (!el) {
			console.warn(`[DefineXML export] MethodDef ${oid} not found; skipping change`);
			continue;
		}
		applyMethodDefFieldChanges(ctx, el, record.changes);
	}
}

///////////////////////////////////////////////////////////////////////
// CommentDef (comments) — MODIFIED/DELETED only
///////////////////////////////////////////////////////////////////////

function applyCommentDefChanges(
	ctx: SerializerContext,
	changesByOid: Record<string, ChangeRecord>
) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'CommentDef', oid);
			continue;
		}
		let el = findMetaDataVersionChild(ctx.metaDataVersion, 'CommentDef', oid);
		if (!el) {
			if (record.type !== 'ADDED') {
				console.warn(`[DefineXML export] CommentDef ${oid} not found; skipping change`);
				continue;
			}
			el = createBareDefElement(ctx, 'CommentDef', oid);
			insertChildInOrder(ctx.metaDataVersion, el, METADATA_VERSION_ORDER);
		}
		for (const [field, value] of Object.entries(record.changes)) {
			if (field !== 'Description') continue;
			if (!value) {
				console.warn(
					`[DefineXML export] CommentDef ${oid}: Description is required, skipping removal`
				);
				continue;
			}
			setTranslatedTextChild(
				ctx,
				el,
				'Description',
				COMMENT_DEF_ORDER,
				value as string | null | undefined
			);
		}
	}
}

///////////////////////////////////////////////////////////////////////
// CodeList (codelists) — MODIFIED/DELETED only
///////////////////////////////////////////////////////////////////////

function replaceCodeListItemChildren(
	ctx: SerializerContext,
	codeListEl: Element,
	items: CodeListItem[],
	tagName: 'CodeListItem' | 'EnumeratedItem'
) {
	Array.from(codeListEl.children)
		.filter((c) => c.localName === tagName)
		.forEach((c) => codeListEl.removeChild(c));

	const idx = CODE_LIST_ORDER.indexOf(tagName);
	const anchor =
		Array.from(codeListEl.children).find((c) => CODE_LIST_ORDER.indexOf(c.localName) > idx) ?? null;

	for (const item of items) {
		const el = ctx.xmlDoc.createElementNS(ctx.odmNS, tagName);
		setOrRemoveAttr(el, 'CodedValue', item.CodedValue);
		setOrRemoveAttr(el, 'OrderNumber', item.OrderNumber);
		setOrRemoveYesAttr(el, 'def:ExtendedValue', item.ExtendedValue);

		if (tagName === 'CodeListItem') {
			setOrRemoveAttr(el, 'Rank', item.Rank);
			if (item.Decode?.TranslatedText) {
				const decodeEl = ctx.xmlDoc.createElementNS(ctx.odmNS, 'Decode');
				const ttEl = ctx.xmlDoc.createElementNS(ctx.odmNS, 'TranslatedText');
				ttEl.setAttribute('xml:lang', item.Decode.Lang || 'en');
				ttEl.textContent = item.Decode.TranslatedText;
				decodeEl.appendChild(ttEl);
				el.appendChild(decodeEl);
			} else {
				console.warn(
					`[DefineXML export] CodeListItem ${item.CodedValue} is missing a required Decode`
				);
			}
		}

		for (const alias of item.Aliases || []) {
			const aliasEl = ctx.xmlDoc.createElementNS(ctx.odmNS, 'Alias');
			setOrRemoveAttr(aliasEl, 'Name', alias.Name);
			setOrRemoveAttr(aliasEl, 'Context', alias.Context);
			el.appendChild(aliasEl);
		}

		codeListEl.insertBefore(el, anchor);
	}
}

function applyCodeListChanges(ctx: SerializerContext, changesByOid: Record<string, ChangeRecord>) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'CodeList', oid);
			continue;
		}
		const el = findMetaDataVersionChild(ctx.metaDataVersion, 'CodeList', oid);
		if (!el) {
			console.warn(`[DefineXML export] CodeList ${oid} not found; skipping change`);
			continue;
		}
		for (const [field, value] of Object.entries(record.changes)) {
			switch (field) {
				case 'Name':
					setOrRemoveAttr(el, 'Name', value);
					break;
				case 'CodeListItems':
					replaceCodeListItemChildren(ctx, el, value as CodeListItem[], 'CodeListItem');
					break;
				case 'EnumeratedItems':
					replaceCodeListItemChildren(ctx, el, value as CodeListItem[], 'EnumeratedItem');
					break;
				default:
					break;
			}
		}
	}
}

///////////////////////////////////////////////////////////////////////
// WhereClauseDef (whereclauses)
///////////////////////////////////////////////////////////////////////

function replaceRangeCheckChildren(
	ctx: SerializerContext,
	wcEl: Element,
	rangeChecks: RangeCheck[]
) {
	Array.from(wcEl.children)
		.filter((c) => c.localName === 'RangeCheck')
		.forEach((c) => wcEl.removeChild(c));

	if (rangeChecks.length === 0) {
		// A WhereClauseDef with zero RangeChecks is schema-invalid (the package's own
		// serializer.xsd.test.ts proves real xmllint schema validation rejects it) — block the
		// export rather than silently writing invalid XML that would only surface later, in a
		// PMDA/FDA validator tool. exportChangedDefineFiles already catches and surfaces thrown
		// errors to the user.
		throw new Error(
			`WhereClauseDef ${wcEl.getAttribute('OID')} would have zero RangeChecks, which is not valid Define-XML — at least one condition is required.`
		);
	}

	for (const rc of rangeChecks) {
		const el = ctx.xmlDoc.createElementNS(ctx.odmNS, 'RangeCheck');
		el.setAttribute('Comparator', rc.Comparator);
		el.setAttribute('SoftHard', rc.SoftHard);
		el.setAttribute('def:ItemOID', rc.ItemOID);
		for (const cv of rc.CheckValues || []) {
			const cvEl = ctx.xmlDoc.createElementNS(ctx.odmNS, 'CheckValue');
			cvEl.textContent = cv;
			el.appendChild(cvEl);
		}
		// RangeCheck is the only child element type WhereClauseDef has; append preserves array order.
		wcEl.appendChild(el);
	}
}

function applyWhereClauseDefFieldChanges(
	ctx: SerializerContext,
	el: Element,
	changes: Record<string, unknown>
) {
	for (const [field, value] of Object.entries(changes)) {
		switch (field) {
			case 'CommentOID':
				setOrRemoveAttr(el, 'def:CommentOID', value);
				break;
			case 'RangeChecks':
				replaceRangeCheckChildren(ctx, el, value as RangeCheck[]);
				break;
			default:
				break;
		}
	}
}

function applyWhereClauseDefChanges(
	ctx: SerializerContext,
	changesByOid: Record<string, ChangeRecord>
) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'WhereClauseDef', oid);
			continue;
		}
		let el = findMetaDataVersionChild(ctx.metaDataVersion, 'WhereClauseDef', oid);
		if (!el) {
			if (record.type !== 'ADDED') {
				console.warn(`[DefineXML export] WhereClauseDef ${oid} not found; skipping change`);
				continue;
			}
			el = createBareDefElement(ctx, 'WhereClauseDef', oid);
			insertChildInOrder(ctx.metaDataVersion, el, METADATA_VERSION_ORDER);
		}
		applyWhereClauseDefFieldChanges(ctx, el, record.changes);
	}
}

///////////////////////////////////////////////////////////////////////
// ValueListDef (valuelists)
///////////////////////////////////////////////////////////////////////

function applyValueListDefFieldChanges(
	ctx: SerializerContext,
	el: Element,
	changes: Record<string, unknown>
) {
	for (const [field, value] of Object.entries(changes)) {
		switch (field) {
			case 'Description':
				setTranslatedTextChild(
					ctx,
					el,
					'Description',
					VALUE_LIST_DEF_ORDER,
					value as string | null | undefined
				);
				break;
			case 'ItemRefs':
				if (Array.isArray(value) && value.length === 0) {
					// A ValueListDef with zero ItemRefs is schema-invalid — block the export
					// rather than silently writing invalid XML (see replaceRangeCheckChildren's
					// identical reasoning above). exportChangedDefineFiles already catches and
					// surfaces thrown errors to the user.
					throw new Error(
						`ValueListDef ${el.getAttribute('OID')} would have zero ItemRefs, which is not valid Define-XML — at least one item reference is required.`
					);
				}
				replaceItemRefChildren(ctx, el, value as ItemRefLike[], VALUE_LIST_DEF_ORDER);
				break;
			default:
				break;
		}
	}
}

function applyValueListDefChanges(
	ctx: SerializerContext,
	changesByOid: Record<string, ChangeRecord>
) {
	for (const [oid, record] of Object.entries(changesByOid)) {
		if (record.type === 'DELETED') {
			removeMetaDataVersionChild(ctx, 'ValueListDef', oid);
			continue;
		}
		let el = findMetaDataVersionChild(ctx.metaDataVersion, 'ValueListDef', oid);
		if (!el) {
			if (record.type !== 'ADDED') {
				console.warn(`[DefineXML export] ValueListDef ${oid} not found; skipping change`);
				continue;
			}
			el = createBareDefElement(ctx, 'ValueListDef', oid);
			insertChildInOrder(ctx.metaDataVersion, el, METADATA_VERSION_ORDER);
		}
		applyValueListDefFieldChanges(ctx, el, record.changes);
	}
}
