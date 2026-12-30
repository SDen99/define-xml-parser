# define-xml-parser

Parse and serialize CDISC Define-XML 2.0/2.1 documents with full Value-Level Metadata (VLM) and Analysis Results Metadata (ARM) support.

## Installation

```bash
npm install define-xml-parser
```

## Features

- **Full Define-XML 2.0/2.1 support** - Parses all standard elements
- **Value-Level Metadata (VLM)** - Complete WhereClauseDef and ValueListDef extraction
- **Analysis Results Metadata (ARM)** - AnalysisResult parsing with datasets and variables
- **Round-trip serialization** - Surgically patch XML while preserving original structure
- **Browser-native** - Uses DOMParser, no external XML dependencies
- **TypeScript-first** - Full type definitions via `cdisc-types`

## Usage

### Parsing Define-XML

```typescript
import { parseDefineXML } from 'define-xml-parser';

const xmlString = await fetch('define.xml').then(r => r.text());
const define = await parseDefineXML(xmlString);

// Access datasets
for (const itemGroup of define.ItemGroups) {
    console.log(`Dataset: ${itemGroup.Name}`);
    console.log(`Variables: ${itemGroup.ItemRefs.length}`);
}

// Access variables with VLM
for (const itemDef of define.ItemDefs) {
    console.log(`Variable: ${itemDef.Name}`);
    if (itemDef.ValueListOID) {
        console.log(`  Has VLM: ${itemDef.ValueListOID}`);
    }
}

// Access codelists
for (const codeList of define.CodeLists) {
    console.log(`CodeList: ${codeList.Name}`);
    const items = codeList.CodeListItems || codeList.EnumeratedItems || [];
    console.log(`  Items: ${items.length}`);
}

// Access where clauses
for (const wc of define.WhereClauseDefs) {
    console.log(`WhereClause: ${wc.OID}`);
    for (const rc of wc.RangeChecks) {
        console.log(`  ${rc.ItemOID} ${rc.Comparator} ${rc.CheckValues.join(', ')}`);
    }
}

// Access analysis results (ARM)
for (const result of define.AnalysisResults) {
    console.log(`Analysis: ${result.Description}`);
    console.log(`  Purpose: ${result.Purpose}`);
}
```

### Serializing Changes

The serializer uses a surgical patching approach - it re-parses the original XML and only modifies elements that have changed, preserving the original structure, namespaces, and formatting.

```typescript
import { parseDefineXML, exportDefineXML } from 'define-xml-parser';
import type { ChangesForDefineType } from 'define-xml-parser';

// Parse original
const originalXml = await fetch('define.xml').then(r => r.text());
const define = await parseDefineXML(originalXml);

// Track changes
const changes: ChangesForDefineType = {
    variables: {
        'IT.DM.AGE': {
            type: 'MODIFIED',
            changes: {
                Description: 'Age of subject in years',
                Length: '3'
            }
        }
    },
    comments: {
        'COM.NEW.1': {
            type: 'ADDED',
            changes: {
                Description: 'New comment added programmatically'
            }
        }
    }
};

// Export modified XML
const modifiedXml = exportDefineXML(originalXml, 'sdtm', changes);
```

### Supported Change Types

The serializer supports modifications to:

| Item Type | Create | Modify | Delete |
|-----------|--------|--------|--------|
| Variables (ItemDef) | ✓ | ✓ | ✓ |
| Datasets (ItemGroupDef) | - | ✓ | ✓ |
| Methods (MethodDef) | - | ✓ | ✓ |
| Comments (CommentDef) | ✓ | ✓ | ✓ |
| CodeLists | - | ✓ | ✓ |
| WhereClauseDefs | ✓ | ✓ | ✓ |
| ValueListDefs | ✓ | ✓ | ✓ |

## Parsed Structure

The parser returns a `ParsedDefineXML` object with the following structure:

```typescript
interface ParsedDefineXML {
    Study: Study;
    MetaData: MetaData;
    Standards: Standard[];
    ItemGroups: ItemGroup[];      // Datasets with nested ItemRefs
    ItemDefs: ItemDef[];          // Variable definitions
    Methods: Method[];            // Derivation methods
    Comments: Comment[];          // Annotations
    CodeLists: CodeList[];        // Controlled terminology
    WhereClauseDefs: WhereClauseDef[];  // VLM conditions
    ValueListDefs: ValueListDef[];      // VLM definitions
    Dictionaries: Dictionary[];   // External dictionaries (MedDRA, etc.)
    Documents: Document[];        // External document references
    AnalysisResults: AnalysisResult[];  // ARM data
}
```

## Comparison with Alternatives

| Feature | define-xml-parser | parse-define-xml |
|---------|-------------------|------------------|
| VLM Support | ✓ Full | ✗ No |
| ARM Support | ✓ Full | ✗ No |
| Serialization | ✓ Round-trip | ✗ Parse only |
| Define-XML 2.1 | ✓ | ✓ |
| Define-XML 2.0 | ✓ | ✓ |
| Browser-native | ✓ | ✓ |
| TypeScript | ✓ | ✓ |

## Standards Supported

- Define-XML 2.0
- Define-XML 2.1
- SDTM (Study Data Tabulation Model)
- ADaM (Analysis Data Model)

## Related Packages

- [cdisc-types](https://www.npmjs.com/package/cdisc-types) - TypeScript type definitions for CDISC standards

## License

MIT
