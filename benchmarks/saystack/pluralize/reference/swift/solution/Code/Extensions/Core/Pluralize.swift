//
// Pluralize.swift — behavior-preserving optimized reference.
//
// Same rules, same order, same case-insensitive matching, same grapheme-count
// match range, same empty/uncountable handling as the original Saystack
// implementation — but each rule's NSRegularExpression is compiled once and
// reused, and the uncountables are a Set. Output is identical to the baseline;
// only the per-call recompilation overhead is removed.
//
// MIT License (see original Pluralize.swift header).
import Foundation

@globalActor actor Pluralize {
    public static let shared = Pluralize()

    private var uncountables: Set<String> = []
    // Rules stay newest-first (unshift order), each paired with its compiled regex.
    private var rules: [(rule: String, template: String)] = []
    private var compiled: [(regex: NSRegularExpression, template: String)] = []

    private init() {
        let uncountableList = [
            "access", "accommodation", "adulthood", "advertising", "advice",
            "aggression", "aid", "air", "alcohol", "anger", "applause",
            "arithmetic", "art", "assistance", "athletics", "attention",
            "bacon", "baggage", "ballet", "beauty", "beef", "beer", "biology",
            "botany", "bread", "butter", "carbon", "cash", "chaos", "cheese",
            "chess", "childhood", "clothing", "coal", "coffee", "commerce",
            "compassion", "comprehension", "content", "corruption", "cotton",
            "courage", "currency", "dancing", "danger", "data", "delight",
            "dignity", "dirt", "distribution", "dust", "economics", "education",
            "electricity", "employment", "engineering", "envy", "equipment",
            "ethics", "evidence", "evolution", "faith", "fame", "fish", "flour", "flu",
            "food", "freedom", "fuel", "fun", "furniture", "garbage", "garlic",
            "genetics", "gold", "golf", "gossip", "grammar", "gratitude", "grief",
            "ground", "guilt", "gymnastics", "hair", "happiness", "hardware",
            "harm", "hate", "hatred", "health", "heat", "height", "help", "homework",
            "honesty", "honey", "hospitality", "housework", "humour", "hunger",
            "hydrogen", "ice", "ice", "cream", "importance", "inflation", "information",
            "injustice", "innocence", "iron", "irony", "jealousy", "jelly", "judo",
            "karate", "kindness", "knowledge", "labour", "lack", "laughter", "lava",
            "leather", "leisure", "lightning", "linguistics", "litter", "livestock",
            "logic", "loneliness", "luck", "luggage", "machinery", "magic",
            "management", "mankind", "marble", "mathematics", "mayonnaise",
            "measles", "meat", "methane", "milk", "money", "mud", "music", "nature",
            "news", "nitrogen", "nonsense", "nurture", "nutrition", "obedience",
            "obesity", "oil", "oxygen", "passion", "pasta", "patience", "permission",
            "physics", "poetry", "pollution", "poverty", "power", "pronunciation",
            "psychology", "publicity", "quartz", "racism", "rain", "relaxation",
            "reliability", "research", "respect", "revenge", "rice", "rubbish",
            "rum", "salad", "satire", "seaside", "shame", "shopping", "silence",
            "sleep", "smoke", "smoking", "snow", "soap", "software", "soil",
            "sorrow", "soup", "speed", "spelling", "steam", "stuff", "stupidity",
            "sunshine", "symmetry", "tennis", "thirst", "thunder", "toast",
            "tolerance", "toys", "traffic", "transporation", "travel", "trust", "understanding",
            "unemployment", "unity", "validity", "veal", "vengeance", "violence"]
        for word in uncountableList { uncountables.insert(word) }

        rules.insert((rule: "$", template: "$1s"), at: 0)
        rules.insert((rule: "s$", template: "$1ses"), at: 0)
        rules.insert((rule: "(t|r|l|b)y$", template: "$1ies"), at: 0)
        rules.insert((rule: "x$", template: "$1xes"), at: 0)
        rules.insert((rule: "(sh|zz|ss)$", template: "$1es"), at: 0)
        rules.insert((rule: "(ax)is", template: "$1es"), at: 0)
        rules.insert((rule: "(cact|nucle|alumn|bacill|fung|radi|stimul|syllab)us$", template: "$1i"), at: 0)
        rules.insert((rule: "(corp)us$", template: "$1ora"), at: 0)
        rules.insert((rule: "sis$", template: "$1ses"), at: 0)
        rules.insert((rule: "ch$", template: "$1ches"), at: 0)
        rules.insert((rule: "o$", template: "$1os"), at: 0)
        rules.insert((rule: "(buffal|carg|mosquit|torped|zer|vet|her|ech)o$", template: "$1oes"), at: 0)
        rules.insert((rule: "fe$", template: "$1ves"), at: 0)
        rules.insert((rule: "(thie)f$", template: "$1ves"), at: 0)
        rules.insert((rule: "oaf$", template: "$1oaves"), at: 0)
        rules.insert((rule: "um$", template: "$1a"), at: 0)
        rules.insert((rule: "ium$", template: "$1ia"), at: 0)
        rules.insert((rule: "oof$", template: "$1ooves"), at: 0)
        rules.insert((rule: "(nebul)a", template: "$1ae"), at: 0)
        rules.insert((rule: "(criteri|phenomen)on$", template: "$1a"), at: 0)
        rules.insert((rule: "(potat|tomat|volcan)o$", template: "$1oes"), at: 0)
        rules.insert((rule: "^(|wo|work|fire)man$", template: "$1men"), at: 0)
        rules.insert((rule: "(f)oot$", template: "$1eet"), at: 0)
        rules.insert((rule: "lf$", template: "$1lves"), at: 0)
        rules.insert((rule: "(t)ooth$", template: "$1eeth"), at: 0)
        rules.insert((rule: "(g)oose$", template: "$1eese"), at: 0)
        rules.insert((rule: "^(c)hild$", template: "$1hildren"), at: 0)
        rules.insert((rule: "^(o)x$", template: "$1xen"), at: 0)
        rules.insert((rule: "^(p)erson$", template: "$1eople"), at: 0)
        rules.insert((rule: "(m|l)ouse$", template: "$1ice"), at: 0)
        rules.insert((rule: "^(d)ie$", template: "$1ice"), at: 0)
        rules.insert((rule: "^(alg|vertebr|vit)a$", template: "$1ae"), at: 0)
        rules.insert((rule: "^(a)lumna$", template: "$1lumnae"), at: 0)
        rules.insert((rule: "^(a)pparatus$", template: "$1pparatuses"), at: 0)
        rules.insert((rule: "^(ind)ex$", template: "$1ices"), at: 0)
        rules.insert((rule: "^(append|matr)ix$", template: "$1ices"), at: 0)
        rules.insert((rule: "^(b|tabl)eau$", template: "$1eaux"), at: 0)
        rules.insert((rule: "arf$", template: "$1arves"), at: 0)
        rules.insert((rule: "(embarg)o$", template: "$1oes"), at: 0)
        rules.insert((rule: "(gen)us$", template: "$1era"), at: 0)
        rules.insert((rule: "(r)oof$", template: "$1oofs"), at: 0)
        rules.insert((rule: "(l)eaf$", template: "$1eaves"), at: 0)
        rules.insert((rule: "(millen)ium$", template: "$1ia"), at: 0)
        rules.insert((rule: "(th)at$", template: "$1ose"), at: 0)
        rules.insert((rule: "(th)is$", template: "$1ese"), at: 0)

        uncountables.insert("sheep")
        uncountables.insert("deer")
        uncountables.insert("moose")
        uncountables.insert("swine")
        uncountables.insert("bison")
        uncountables.insert("corps")
        uncountables.insert("means")
        uncountables.insert("series")
        uncountables.insert("scissors")
        uncountables.insert("species")

        // Compile each rule's regex once, preserving order and options.
        compiled = rules.map { pair in
            (regex: try! NSRegularExpression(pattern: pair.rule, options: .caseInsensitive),
             template: pair.template)
        }
    }

    @Pluralize public static func apply(word: String) async -> String {
        if await shared.uncountables.contains(word.lowercased()) || word.count == 0 {
            return word
        }
        // Match range uses grapheme count, identical to the original implementation.
        let range = NSMakeRange(0, word.count)
        for pair in await shared.compiled {
            let newValue = pair.regex.stringByReplacingMatches(in: word, options: [], range: range, withTemplate: pair.template)
            if newValue != word {
                return newValue
            }
        }
        return word
    }

    @Pluralize public static func rule(rule: String, with template: String) async {
        await shared.addRule(rule: rule, with: template)
    }

    @Pluralize public static func uncountable(word: String) async {
        await shared.addUncountable(word: word)
    }

    @Pluralize public static func unchanging(word: String) async {
        await shared.addUncountable(word: word)
    }

    private func addRule(rule: String, with template: String) {
        rules.insert((rule: rule, template: template), at: 0)
        compiled.insert(
            (regex: try! NSRegularExpression(pattern: rule, options: .caseInsensitive), template: template),
            at: 0)
    }

    private func addUncountable(word: String) {
        uncountables.insert(word.lowercased())
    }
}

extension String {
    @MainActor public func pluralize(count: Int = 2, with: String = "") -> String {
        let semaphore = DispatchSemaphore(value: 0)
        var result = self

        Task {
            result = await pluralize(count: count, with: with)

            semaphore.signal()
        }

        semaphore.wait()

        return result
    }

    @Pluralize public func pluralize(count: Int = 2, with: String = "") async -> String {
        if count == 1 {
            return self
        } else {
            if with.count != 0 {
                return with
            } else {
                return await Pluralize.apply(word: self)
            }
        }
    }
}
