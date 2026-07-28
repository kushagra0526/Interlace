export class RGA {
    // Nodes in insertion order (index 0 = sentinel root)
    #nodes = [
        { id: { siteId: "", clock: -1 }, value: "", afterId: null, isDeleted: true },
    ];

    #find(id) {
        if (id === null) return 0; // sentinel
        const i = this.#nodes.findIndex(
            (n) => n.id.siteId === id.siteId && n.id.clock === id.clock
        );
        if (i === -1) throw new Error(`RGA: unknown id ${JSON.stringify(id)}`);
        return i;
    }

    insert(id, value, afterId) {
        const afterIdx = this.#find(afterId);

        // Scan forward past siblings that rank higher (greater siteId = comes first)
        let insertAt = afterIdx + 1;
        while (
            insertAt < this.#nodes.length &&
            this.#nodes[insertAt].afterId !== null &&
            // ponytail: simple string compare — sufficient for siteId strings like UUIDs or "A","B"
            this.#idEquals(this.#nodes[insertAt].afterId, afterId) &&
            this.#nodes[insertAt].id.siteId > id.siteId
        ) {
            insertAt++;
        }

        this.#nodes.splice(insertAt, 0, { id, value, afterId, isDeleted: false });
    }

    delete(id) {
        const i = this.#find(id);
        this.#nodes[i].isDeleted = true;
    }

    toText() {
        return this.#nodes
            .filter((n) => !n.isDeleted)
            .map((n) => n.value)
            .join("");
    }

    // Returns visible nodes in document order (excludes tombstones and sentinel)
    visibleNodes() {
        return this.#nodes.filter((n) => !n.isDeleted && n.id.clock !== -1);
    }

    #idEquals(a, b) {
        if (b === null) return a.siteId === "" && a.clock === -1;
        return a.siteId === b.siteId && a.clock === b.clock;
    }
}
