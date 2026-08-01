// A room name has to be short and permanent, which leaves nowhere to say what
// the room is actually for. The description is the mutable half of that pair.
export const up = ({ context: db }) => {
	db.exec("ALTER TABLE rooms ADD COLUMN description TEXT;");
};

export const down = ({ context: db }) => {
	db.exec("ALTER TABLE rooms DROP COLUMN description;");
};
