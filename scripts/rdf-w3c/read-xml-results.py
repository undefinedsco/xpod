import json
import sys
import xml.etree.ElementTree as ET


NS = {"sr": "http://www.w3.org/2005/sparql-results#"}
STRING = "http://www.w3.org/2001/XMLSchema#string"
LANG_STRING = "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString"
XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"


def read_result(path):
    root = ET.parse(path).getroot()
    boolean = root.find("sr:boolean", NS)
    if boolean is not None:
        value = (boolean.text or "").strip()
        if value not in ("true", "false"):
            raise ValueError("Invalid SPARQL result boolean")
        return {"boolean": value == "true"}

    variables = [variable.attrib["name"] for variable in root.findall("sr:head/sr:variable", NS)]
    results = root.find("sr:results", NS)
    if results is None:
        raise ValueError("Expected SPARQL SELECT results")
    rows = []
    for result in results.findall("sr:result", NS):
        row = {}
        for binding in result.findall("sr:binding", NS):
            if len(binding) != 1:
                raise ValueError("Expected one RDF term per binding")
            term = binding[0]
            kind = term.tag.removeprefix("{" + NS["sr"] + "}")
            value = term.text or ""
            if kind == "literal":
                language = term.get(XML_LANG, "").lower()
                row[binding.attrib["name"]] = [
                    kind, value, term.get("datatype", LANG_STRING if language else STRING), language
                ]
            elif kind in ("uri", "bnode"):
                row[binding.attrib["name"]] = [kind, value]
            else:
                raise ValueError(f"Unexpected RDF term: {kind}")
        rows.append(row)
    return {"variables": variables, "rows": rows}


results = {}
for path in json.load(sys.stdin):
    try:
        results[path] = read_result(path)
    except (ET.ParseError, OSError, ValueError, KeyError) as error:
        results[path] = {"error": str(error)}
print(json.dumps(results))
