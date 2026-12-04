"""Render the local Unraid template for a published container image."""
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

image, destination = sys.argv[1:]
template = ET.parse(Path(__file__).with_name("bambu-mcp.xml"))
template.find("Repository").text = image
template.write(destination, encoding="utf-8", xml_declaration=True)
